import { Channel, invoke } from "@tauri-apps/api/core";

export interface ConnectionProfile {
  id: string;
  name: string;
  scope: "local" | "network" | "external";
  protocol: "ollama" | "openai-compatible" | "dashscope";
  endpoint: string;
  model: string;
  timeoutSeconds: number;
  /** Missing in saved legacy profiles: retain JSON-object compatibility. */
  outputMode?: "schema" | "json";
}
export interface ConnectionTestResult { models: string[]; message: string; }
export interface IntelligenceAnalysisMetrics {
  elapsedMilliseconds: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  providerMilliseconds?: number;
  loadMilliseconds?: number;
  promptMilliseconds?: number;
  generationMilliseconds?: number;
}
/** Observed transport facts, not effective provider context or output limits.
 * Token/duration counters remain in metrics; no source or credential is copied. */
export interface IntelligenceAnalysisDiagnostics {
  protocol: ConnectionProfile["protocol"];
  outputMode: "schema" | "json";
  /** Null only for a legacy Ollama response that omitted the reason. */
  completionReason: "stop" | null;
  promptBytes: number;
  schemaBytes: number | null;
  requestBodyBytes: number;
  /** Explicitly sent 0 for Ollama; omitted provider option is represented by null. */
  sentTemperature: 0 | null;
  /** Declared typed-fact route options, not independently verified model limits. */
  sentFactOptions?: { temperature: 0; num_ctx: 16384; num_predict: 4096; repeat_last_n: 512; repeat_penalty: 1.1 };
}
export interface IntelligenceAnalysisResult { text: string; model: string; metrics?: IntelligenceAnalysisMetrics; diagnostics?: IntelligenceAnalysisDiagnostics; }

export const intelligenceTransportLimitBytes = 2 * 1024 * 1024;
export const intelligenceSchemaLimitBytes = 64 * 1024;

function requireDesktop() {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) {
    throw new Error("Подключение к ИИ доступно в установленном приложении. Здесь можно настроить профиль и распределить данные вручную.");
  }
}

/** Only the public connection fields cross IPC; credentials never enter the profile. */
export function publicConnectionProfile(profile: ConnectionProfile): ConnectionProfile {
  return { id: profile.id, name: profile.name, scope: profile.scope, protocol: profile.protocol,
    endpoint: profile.endpoint, model: profile.model, timeoutSeconds: profile.timeoutSeconds,
    ...(profile.outputMode === undefined ? {} : { outputMode: profile.outputMode }) };
}

export function validateConnectionProfile(profile: ConnectionProfile, requireModel = false): void {
  if (!profile.id.trim() || profile.id.length > 128 || !profile.name.trim() || profile.name.length > 200) {
    throw new Error("Укажите название подключения.");
  }
  if (!["local", "network", "external"].includes(profile.scope)
    || !["ollama", "openai-compatible", "dashscope"].includes(profile.protocol)) throw new Error("Выберите тип подключения.");
  if (profile.outputMode !== undefined && !["schema", "json"].includes(profile.outputMode)) {
    throw new Error("Выберите формат ответа: схема или JSON.");
  }
  if (!Number.isInteger(profile.timeoutSeconds) || profile.timeoutSeconds < 5 || profile.timeoutSeconds > 600) {
    throw new Error("Время ожидания должно быть от 5 до 600 секунд.");
  }
  if (profile.endpoint.length > 2048 || /[\s\\]/u.test(profile.endpoint)) throw new Error("Укажите корректный адрес ИИ-сервиса.");
  let endpoint: URL;
  try { endpoint = new URL(profile.endpoint); } catch { throw new Error("Укажите полный адрес ИИ-сервиса, начиная с http:// или https://."); }
  if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password
    || endpoint.search || endpoint.hash) throw new Error("Адрес не должен содержать пароль, параметры или фрагмент.");
  // Check the original spelling too: URL canonicalization would accept 127.1 or
  // numeric/hexadecimal aliases as 127.0.0.1 even though they are not permitted.
  const authority = profile.endpoint.match(/^https?:\/\/([^/]+)(?:\/|$)/iu)?.[1]?.toLowerCase();
  const local = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/u.test(authority ?? "");
  if (profile.scope === "local" && !local) throw new Error("Для этого компьютера используйте localhost, 127.0.0.1 или [::1].");
  if (endpoint.protocol === "http:" && (profile.scope !== "local" || !local)) {
    throw new Error("Для сети и внешнего сервиса используйте HTTPS.");
  }
  if (profile.protocol === "dashscope" && !/\/compatible-mode\/v1\/?$/u.test(endpoint.pathname)) {
    throw new Error("Укажите базовый адрес Alibaba Cloud Model Studio с окончанием /compatible-mode/v1.");
  }
  if (profile.model.length > 200 || /[\x00-\x1f\x7f]/u.test(profile.model)
    || (requireModel && !profile.model.trim())) throw new Error("Укажите название модели.");
}

export async function testIntelligenceConnection(profile: ConnectionProfile, apiKey?: string): Promise<ConnectionTestResult> {
  validateConnectionProfile(profile);
  requireDesktop();
  return invoke<ConnectionTestResult>("test_intelligence_connection", { profile: publicConnectionProfile(profile), apiKey: apiKey || null });
}

export async function runIntelligenceAnalysis(
  profile: ConnectionProfile, prompt: string, apiKey?: string, requestId = crypto.randomUUID(),
  responseSchema?: Record<string, unknown>,
): Promise<IntelligenceAnalysisResult> {
  validateConnectionProfile(profile, true);
  if (!prompt.trim()) throw new Error("Добавьте текст для анализа.");
  if (new TextEncoder().encode(prompt).byteLength > intelligenceTransportLimitBytes) {
    throw new Error("Текст слишком большой. Разделите его на части размером до 2 МБ.");
  }
  if (profile.outputMode === "schema") {
    if (!responseSchema || Array.isArray(responseSchema) || responseSchema.type !== "object") {
      throw new Error("Для ответа по схеме нужна JSON-схема объекта.");
    }
    let serialized: string;
    try { serialized = JSON.stringify(responseSchema); }
    catch { throw new Error("Не удалось подготовить JSON-схему ответа."); }
    if (new TextEncoder().encode(serialized).byteLength > intelligenceSchemaLimitBytes) {
      throw new Error("JSON-схема ответа превышает 64 КБ.");
    }
  }
  requireDesktop();
  return invoke<IntelligenceAnalysisResult>("run_intelligence_analysis", {
    profile: publicConnectionProfile(profile), prompt, apiKey: apiKey || null, requestId,
    ...(profile.outputMode === "schema" ? { responseSchema } : {}),
  });
}

/** Stops local waiting and closes the transport; a remote provider may keep generating. */
export async function cancelIntelligenceRequest(requestId: string): Promise<void> {
  requireDesktop();
  return invoke<void>("cancel_intelligence_request", { requestId });
}

/** Only the new fact route changes generation parameters. Other protocols use
 * their existing transport with an explicitly UNKNOWN output/context budget. */
export async function runContractFactAnalysis(profile: ConnectionProfile, prompt: string, apiKey: string | undefined,
  requestId: ReturnType<typeof crypto.randomUUID>, responseSchema: Record<string, unknown>): Promise<IntelligenceAnalysisResult> {
  if (profile.protocol !== 'ollama') return runIntelligenceAnalysis(profile, prompt, apiKey, requestId, responseSchema);
  validateConnectionProfile(profile, true); requireDesktop();
  if (!prompt.trim() || new TextEncoder().encode(prompt).byteLength > intelligenceTransportLimitBytes) throw new Error('Текст запроса фактов отсутствует или превышает 2 МиБ.');
  if (profile.outputMode === 'schema' && (responseSchema.type !== 'object' || new TextEncoder().encode(JSON.stringify(responseSchema)).byteLength > intelligenceSchemaLimitBytes)) throw new Error('Некорректная или слишком большая схема фактов.');
  return invoke<IntelligenceAnalysisResult>('run_contract_fact_analysis', {
    profile: publicConnectionProfile(profile), prompt, apiKey: apiKey || null, requestId,
    ...(profile.outputMode === 'schema' ? { responseSchema } : {}),
  });
}

export interface IntelligenceChatTurn {
  role: "user" | "assistant";
  content: string;
}

export async function runIntelligenceChat(
  profile: ConnectionProfile, turns: IntelligenceChatTurn[], apiKey: string | undefined, requestId: string,
  onChunk?: (chunk: string) => void,
): Promise<{ text: string; truncated: boolean }> {
  validateConnectionProfile(profile, true);
  requireDesktop();
  // The desktop Magnitude relay only accepts complete responses. The readiness
  // probe also stays synchronous and uses the same validated profile.
  const endpoint = new URL(profile.endpoint);
  const localRelay = profile.scope === "local" && endpoint.port === "10102";
  const channel = onChunk && !localRelay && profile.protocol !== "dashscope" ? new Channel<string>(onChunk) : undefined;
  return invoke("run_intelligence_chat", { profile: publicConnectionProfile(profile), turns, apiKey: apiKey || null,
    requestId, ...(channel ? { onChunk: channel } : {}) });
}
