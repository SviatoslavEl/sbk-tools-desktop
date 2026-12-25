import { useMemo, useState } from "react";
import { readMail, mergeInvitation, procedureKey } from "./sources";
import { defaultRule } from "./assessment";
import { markSignificantChange } from "./domain";
import { emptyQuestion, emptyRequirement, type ProcurementData } from "./types";
const sourceLines = (v: ProcurementData["documentVersions"][number]) =>
  v.fragments
    .flatMap((f) =>
      f.text
        .split(/\r?\n/)
        .map((line) => ({ line: line.trim(), locator: f.locator })),
    )
    .filter((x) => x.line);
export function suggestRules(item: ProcurementData) {
  const current = new Map(item.documentVersions.map((v) => [v.documentId, v]));
  const known = new Set(
    item.requirements.map((r) => r.rule?.sourceVersion + "|" + r.text),
  );
  const found = [];
  const similar = new Map<string, { text: string; source: string }>();
  const differences = [];
  for (const v of current.values()) {
    const lines = sourceLines(v);
    const old = item.documentVersions.find(
      (d) => d.versionId === v.supersedesVersionId,
    );
    if (old) {
      const before = new Set(sourceLines(old).map((x) => x.line)),
        after = new Set(lines.map((x) => x.line));
      differences.push({
        name: v.fileName,
        old: old.fileName,
        removed: [...before].filter((x) => !after.has(x)),
        added: [...after].filter((x) => !before.has(x)),
      });
    }
    for (const { line, locator } of lines) {
      if (
        !/долж[не]|обязат|требу|необходимо|не менее|свыше|сертификат|лицензи|критери|балл|подтверд|запрещ|срок подач|субподряд/iu.test(
          line,
        )
      )
        continue;
      const source = v.fileName + " · " + locator;
      const key = line
        .toLowerCase()
        .replace(/[\d .,]+/g, " ")
        .trim();
      const other = similar.get(key);
      const conflict = other && other.text !== line ? other : null;
      similar.set(key, { text: line, source });
      const id = v.versionId + "|" + line;
      if (known.has(id)) continue;
      known.add(id);
      found.push({
        text: line,
        source,
        version: v.versionId,
        locator,
        conflict,
      });
    }
  }
  return { found, differences };
}
const labels = {
  organizer: "Организатор",
  procedureId: "Процедура",
  lot: "Лот",
  customer: "Заказчик",
  subject: "Предмет",
  platform: "Площадка",
  sourceUrl: "Ссылка",
  submissionDeadline: "Подача",
  submissionTime: "Время",
  timeZone: "Часовой пояс",
  questionDeadline: "Вопросы",
  responsible: "Ответственный",
  nmc: "НМЦ",
};
export function AttachmentFields({
  item,
  onChange,
}: {
  item: ProcurementData;
  onChange: (p: ProcurementData) => void;
}) {
  const choices = useMemo(
    () =>
      [
        ...new Map(
          item.documentVersions.map((v) => [v.documentId, v]),
        ).values(),
      ].flatMap((v) => {
        const plain = v.fragments
          .map((f) => f.text)
          .join("\n")
          .slice(0, 300000);
        return readMail("Content-Type: text/plain\n\n" + plain).map(
          (source, i) => ({
            ...source,
            sender: v.fileName,
            messageId: v.versionId + "-" + i,
            sentAt: v.addedAt,
          }),
        );
      }),
    [item.documentVersions],
  );
  const visible = choices.filter(
    (s) =>
      Object.keys(labels).some((k) => s[k as keyof typeof labels]) &&
      !item.correspondence?.some((a) => a.messageId === s.messageId),
  );
  if (!visible.length) return null;
  return (
    <details className="bid-rule">
      <summary>Реквизиты из документов · {visible.length}</summary>
      {visible.map((s) => {
        const diff = mergeInvitation(item, s);
        const other =
          procedureKey(item) &&
          procedureKey(s) &&
          procedureKey(item) !== procedureKey(s);
        return (
          <article key={s.messageId}>
            <strong>{s.sender}</strong>
            {s.priceIssue && <p role="alert">{s.priceRaw} · {s.priceIssue}</p>}
            {(Object.keys(labels) as Array<keyof typeof labels>)
              .filter((k) => s[k])
              .map((k) => (
                <p key={k}>
                  {labels[k]} · {s[k]} {k==="nmc" && s.currency}{" "}
                  {diff.conflicts.includes(k) &&
                    "· конфликт, останется " + item[k]}
                </p>
              ))}
            {other ? (
              <p>Другая процедура или лот. Требуется отдельная карточка.</p>
            ) : (
              <button
                type="button"
                className="secondary"
                onClick={() => onChange(markSignificantChange(diff.next))}
              >
                Заполнить пустые поля
              </button>
            )}
          </article>
        );
      })}
    </details>
  );
}
export function RuleProposals({
  item,
  onChange,
}: {
  item: ProcurementData;
  onChange: (p: ProcurementData) => void;
}) {
  const { found, differences } = useMemo(
    () => suggestRules(item),
    [item.documentVersions, item.requirements],
  );
  const [limit, more] = useState(12);
  return (
    <>
      {differences.map((diff, i) => (
        <details key={i}>
          <summary>
            {diff.old} → {diff.name} · добавлено {diff.added.length}, исключено{" "}
            {diff.removed.length}
          </summary>
          {diff.removed.map((t) => (
            <p key={t}>
              <del>{t}</del>
            </p>
          ))}
          {diff.added.map((t) => (
            <p key={t}>
              <ins>{t}</ins>
            </p>
          ))}
        </details>
      ))}
      {!!item.documentVersions.length && (
        <details className="bid-rule">
          <summary>Предложения из документов · {found.length}</summary>
          <p>
            Проверьте формулировку, вид и сроки. Числовые расхождения требуют
            уточнения. Приоритет источников не назначен.
          </p>
          {found.slice(0, limit).map((r) => (
            <article className="bid-rule" key={r.version + r.text}>
              <small>{r.source}</small>
              <p>{r.text}</p>
              {r.conflict && (
                <div className="notice warning">
                  Также указано в {r.conflict.source} — {r.conflict.text}
                </div>
              )}
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  const question = r.conflict
                    ? "Просим уточнить, какое условие применяется. " +
                      r.conflict.source +
                      " — «" +
                      r.conflict.text +
                      "». " +
                      r.source +
                      " — «" +
                      r.text +
                      "»."
                    : "";
                  const rule = {
                    ...emptyRequirement(),
                    text: r.text,
                    source: r.source,
                    question,
                    rule: {
                      ...defaultRule(),
                      sourceVersion: r.version,
                      locator: r.locator,
                    },
                  };
                  const questions = question
                    ? [
                        ...item.questions,
                        {
                          ...emptyQuestion(),
                          basis: r.source,
                          text: question,
                          publicText: question,
                        },
                      ]
                    : item.questions;
                  onChange(
                    markSignificantChange({
                      ...item,
                      questions,
                      requirements: [...item.requirements, rule],
                    }),
                  );
                }}
              >
                {r.conflict
                  ? "Добавить условие и черновик вопроса"
                  : "Добавить на проверку"}
              </button>
            </article>
          ))}
          {limit < found.length && (
            <button
              type="button"
              className="secondary"
              onClick={() => more(limit + 12)}
            >
              Показать ещё
            </button>
          )}
        </details>
      )}
    </>
  );
}
