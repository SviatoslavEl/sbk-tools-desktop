import { Fragment } from "react";

function inlineText(text: string) {
  return text.split(/(\x60[^\x60\n]+\x60|\*\*[^*\n]+\*\*)/u).map((part, index) => {
    if (part.startsWith("**") && part.endsWith("**")) return <strong key={index}>{part.slice(2, -2)}</strong>;
    if (part.startsWith("`") && part.endsWith("`")) return <code key={index}>{part.slice(1, -1)}</code>;
    return <Fragment key={index}>{part}</Fragment>;
  });
}

/** Render common chat formatting as React text. Provider output never becomes HTML. */
export function ChatAnswer({ text }: { text: string }) {
  const blocks = text.split(/^`{3}[^\n]*\n([\s\S]*?)(?:\n^`{3}[^\S\n]*$|$(?![\s\S]))/gmu);
  return <div className="iw-chat-answer-text">
    {blocks.map((block, index) => index % 2 === 1
      ? <pre key={index}><code>{block}</code></pre>
      : <Fragment key={index}>{block.trim().split(/\n\s*\n/u).filter(Boolean).map((paragraph, partIndex) => {
        const lines = paragraph.split("\n");
        if (lines.every((line) => /^\s*[-*]\s+/u.test(line))) {
          return <ul key={partIndex}>{lines.map((line, lineIndex) => <li key={lineIndex}>{inlineText(line.replace(/^\s*[-*]\s+/u, ""))}</li>)}</ul>;
        }
        if (lines.every((line) => /^\s*\d+\.\s+/u.test(line))) {
          return <ol key={partIndex} start={Number(lines[0].trim().split(".")[0])}>{lines.map((line, lineIndex) => <li key={lineIndex}>{inlineText(line.replace(/^\s*\d+\.\s+/u, ""))}</li>)}</ol>;
        }
        return <p key={partIndex}>{lines.map((line, lineIndex) => {
          const heading = line.match(/^#{1,6}\s+(.+)$/u);
          return <Fragment key={lineIndex}>{lineIndex > 0 && "\n"}{heading ? <strong>{inlineText(heading[1])}</strong> : inlineText(line)}</Fragment>;
        })}</p>;
      })}</Fragment>)}
  </div>;
}
