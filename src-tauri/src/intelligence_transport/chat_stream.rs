//! Bounded, per-request parser for Ollama NDJSON and chat-completions SSE.
//! The caller owns cancellation. No spawned reader or provider retry survives it.
use super::{
    ChatResponse, ConnectionProtocol, MAX_BYTES, chat_response, check_response, read_json,
    transport_error,
};
use serde_json::Value;
use tauri::ipc::Channel;

const INVALID: &str = "ИИ-сервис вернул некорректный поток ответа.";
const INCOMPLETE: &str = "Модель не завершила ответ. Повторите отправку.";

/// Providers normally put reasoning in a separate field. Some also inline
/// <think> blocks inside content. Hold tag prefixes across arbitrary deltas.
#[derive(Default)]
pub(super) struct VisibleText {
    pub(super) text: String,
    prefix: String,
    hidden: usize,
}

impl VisibleText {
    pub(super) fn push(&mut self, input: &str) {
        const OPEN: [&str; 2] = ["<think>", "<thinking>"];
        const CLOSE: [&str; 2] = ["</think>", "</thinking>"];
        for ch in input.chars() {
            if ch == '<' {
                if self.hidden == 0 {
                    self.text.push_str(&self.prefix);
                }
                self.prefix.clear();
            }
            if self.prefix.is_empty() && ch != '<' {
                if self.hidden == 0 {
                    self.text.push(ch);
                }
                continue;
            }
            self.prefix.push(ch);
            let candidate = self.prefix.to_ascii_lowercase();
            if OPEN.contains(&candidate.as_str()) {
                self.hidden += 1;
            } else if CLOSE.contains(&candidate.as_str()) {
                self.hidden = self.hidden.saturating_sub(1);
            } else if OPEN
                .iter()
                .chain(CLOSE.iter())
                .any(|tag| tag.starts_with(candidate.as_str()))
            {
                continue;
            } else if self.hidden == 0 {
                self.text.push_str(&self.prefix);
            }
            self.prefix.clear();
        }
    }

    pub(super) fn finish(mut self, truncated: bool) -> Result<ChatResponse, String> {
        if self.hidden == 0 && !truncated {
            self.text.push_str(&self.prefix);
        }
        let text = self.text.trim();
        if text.is_empty() {
            return Err("Модель вернула пустой ответ.".into());
        }
        Ok(ChatResponse {
            text: text.to_owned(),
            truncated,
        })
    }
}

struct Decoder {
    protocol: ConnectionProtocol,
    bytes: usize,
    line: Vec<u8>,
    event: String,
    visible: VisibleText,
    truncated: Option<bool>,
}

impl Decoder {
    fn new(protocol: ConnectionProtocol) -> Self {
        Self {
            protocol,
            bytes: 0,
            line: Vec::new(),
            event: String::new(),
            visible: VisibleText::default(),
            truncated: None,
        }
    }

    fn push(&mut self, chunk: &[u8]) -> Result<(), String> {
        self.bytes = self.bytes.saturating_add(chunk.len());
        if self.bytes > MAX_BYTES {
            return Err("Ответ ИИ превышает допустимые 2 МБ.".into());
        }
        // Decode only complete lines. A network frame can end inside UTF-8.
        for &byte in chunk {
            if self.truncated.is_some() {
                break;
            }
            if byte == b'\n' {
                self.end_line()?;
            } else {
                self.line.push(byte);
            }
        }
        Ok(())
    }

    fn end_line(&mut self) -> Result<(), String> {
        let bytes = std::mem::take(&mut self.line);
        let line = std::str::from_utf8(&bytes)
            .map_err(|_| INVALID)?
            .trim_end_matches('\r')
            .trim_start_matches('\u{feff}');
        if self.protocol == ConnectionProtocol::Ollama {
            if !line.trim().is_empty() {
                self.payload(line)?;
            }
        } else if line.is_empty() {
            if !self.event.is_empty() {
                let payload = std::mem::take(&mut self.event);
                self.payload(&payload)?;
            }
        } else if let Some(data) = line.strip_prefix("data:") {
            if !self.event.is_empty() {
                self.event.push('\n');
            }
            self.event.push_str(data.strip_prefix(' ').unwrap_or(data));
        } else if line.starts_with('{') {
            // A gateway may have ignored stream=true and sent one JSON object.
            self.payload(line)?;
        }
        Ok(())
    }

    fn payload(&mut self, data: &str) -> Result<(), String> {
        // [DONE] alone cannot distinguish a valid stop from a filtered result.
        if data.trim() == "[DONE]" {
            return Err(INCOMPLETE.into());
        }
        let packet: Value = serde_json::from_str(data).map_err(|_| INVALID)?;
        if !packet["error"].is_null() {
            return Err(INVALID.into());
        }
        let (message, finish) = match self.protocol {
            ConnectionProtocol::Ollama => {
                let done = packet["done"].as_bool().ok_or(INVALID)?;
                let reason = if done {
                    Some(match &packet["done_reason"] {
                        Value::Null => "stop",
                        value => value.as_str().ok_or(INVALID)?,
                    })
                } else {
                    None
                };
                (&packet["message"], reason)
            }
            ConnectionProtocol::OpenaiCompatible | ConnectionProtocol::Dashscope => {
                let choices = packet["choices"].as_array().ok_or(INVALID)?;
                // Usage-only and moderation frames carry no answer text.
                if choices.is_empty() {
                    return Ok(());
                }
                let choice = &choices[0];
                if !choice["index"].is_null() && choice["index"].as_u64() != Some(0) {
                    return Err(INVALID.into());
                }
                let message = choice.get("delta").unwrap_or(&choice["message"]);
                (message, choice["finish_reason"].as_str())
            }
        };
        if !message["refusal"].is_null() {
            return Err("Модель отказалась отвечать. Уточните запрос.".into());
        }
        let tools = &message["tool_calls"];
        if (!tools.is_null() && !tools.as_array().is_some_and(Vec::is_empty))
            || !message["function_call"].is_null()
        {
            return Err(INCOMPLETE.into());
        }
        self.truncated = match finish {
            None => None,
            Some("stop") => Some(false),
            Some("length") => Some(true),
            Some(_) => return Err(INCOMPLETE.into()),
        };
        // Whitelist content, never reasoning, event metadata or provider errors.
        if !message["content"].is_null() {
            self.visible
                .push(message["content"].as_str().ok_or(INVALID)?);
        }
        Ok(())
    }

    fn finish(mut self) -> Result<ChatResponse, String> {
        if self.truncated.is_none() && !self.line.is_empty() {
            self.end_line()?;
        }
        if self.truncated.is_none() && !self.event.is_empty() {
            self.end_line()?;
        }
        self.visible.finish(self.truncated.ok_or(INCOMPLETE)?)
    }
}

pub(super) async fn read(
    protocol: ConnectionProtocol,
    mut response: reqwest::Response,
    channel: Channel<String>,
) -> Result<ChatResponse, String> {
    check_response(&response)?;
    if protocol != ConnectionProtocol::Ollama
        && response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.split(';').next())
            .is_some_and(|kind| kind.trim().eq_ignore_ascii_case("application/json"))
    {
        // Same HTTP response, no second POST for non-streaming gateways.
        return chat_response(protocol, &read_json(response).await?);
    }
    let mut decoder = Decoder::new(protocol);
    while let Some(chunk) = response.chunk().await.map_err(transport_error)? {
        let start = decoder.visible.text.len();
        decoder.push(&chunk)?;
        let delta = &decoder.visible.text[start..];
        if !delta.is_empty() {
            channel
                .send(delta.to_owned())
                .map_err(|_| "Окно чата недоступно.")?;
        }
        if decoder.truncated.is_some() {
            break;
        }
    }
    decoder.finish()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn ollama_handles_split_utf8_private_thinking_and_truncation() {
        let mut decoder = Decoder::new(ConnectionProtocol::Ollama);
        for fragment in ["Начало <th", "ink>Скрыть ", "мысли</think", ">конец"]
        {
            let frame = json!({"message":{"content":fragment, "thinking":"private", "tool_calls":[]}, "done":false});
            for byte in format!("{frame}\r\n").as_bytes() {
                decoder.push(&[*byte]).unwrap();
                assert!("Начало конец".starts_with(&decoder.visible.text));
            }
        }
        decoder
            .push(br#"{"message":{"content":""},"done":true,"done_reason":"length"}"#)
            .unwrap();
        let reply = decoder.finish().unwrap();
        assert_eq!(reply.text, "Начало конец");
        assert!(reply.truncated);
    }

    #[test]
    fn sse_accepts_comments_multiline_data_and_private_deltas() {
        let mut decoder = Decoder::new(ConnectionProtocol::OpenaiCompatible);
        let stream = concat!(
            ": heartbeat\r\n\r\n",
            "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"private\"}}]}\r\n\r\n",
            "data: {\"choices\":[\r\ndata: {\"delta\":{\"content\":\"Привет\"}}]}\r\n\r\n",
            "data: {\"choices\":[{\"delta\":{\"content\":\"!\"},\"finish_reason\":\"stop\"}]}\n\n",
            "data: [DONE]\n\n"
        );
        for chunk in stream.as_bytes().chunks(3) {
            decoder.push(chunk).unwrap();
        }
        let result = decoder.finish().unwrap();
        assert_eq!(result.text, "Привет!");
        assert!(!result.truncated);
    }

    #[test]
    fn incomplete_refused_malformed_and_oversized_streams_never_commit() {
        for event in [
            r#"{"choices":[{"delta":{"content":"partial"}}]}"#,
            r#"{"error":{"message":"private"}}"#,
            r#"{"choices":[{"delta":{"refusal":"private"},"finish_reason":"stop"}]}"#,
            r#"{"choices":[{"delta":{"tool_calls":[{"id":"private"}]},"finish_reason":"stop"}]}"#,
            r#"{"choices":[{"delta":{"content":"private"},"finish_reason":"content_filter"}]}"#,
            "[DONE]",
            "private",
        ] {
            let mut decoder = Decoder::new(ConnectionProtocol::Dashscope);
            let result = decoder
                .push(format!("data: {event}\n\n").as_bytes())
                .and_then(|_| decoder.finish());
            assert!(!result.err().unwrap().contains("private"));
        }
        let mut decoder = Decoder::new(ConnectionProtocol::Ollama);
        assert!(decoder.push(&vec![b'x'; MAX_BYTES + 1]).is_err());
    }
}
