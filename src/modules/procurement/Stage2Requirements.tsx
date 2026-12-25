import { RequirementFold } from "./BidFold";
import type { LiveStaff } from "./staffProof";
import { RuleProposals } from "./RuleProposals";
import { RuleEditor } from "./AssessmentPanel";
import { markSignificantChange } from "./domain";
import {
  complianceStatuses,
  emptyChecklist,
  emptyRequirement,
  evidenceKinds,
  type ProcurementData,
  type ProcurementRequirement,
} from "./types";

export function Stage2Requirements({
  liveStaff, liveContracts,
  item,
  onChange,
  select,
}: {
  select?: (q: string) => void;
  liveStaff?:LiveStaff, liveContracts?:import("./assessment").LiveContracts;
  item: ProcurementData;
  onChange: (item: ProcurementData) => void;
}) {
  const replace = (requirements: ProcurementRequirement[]) =>
    onChange(markSignificantChange({ ...item, requirements }));
  const update = (id: string, patch: Partial<ProcurementRequirement>) =>
    replace(
      item.requirements.map((entry) =>
        entry.id === id ? { ...entry, ...patch } : entry,
      ),
    );
  const changeStatus = (
    row: ProcurementRequirement,
    next: ProcurementRequirement["status"],
  ) =>
    update(row.id, {
      status: next,
      rule: row.rule && {
        ...row.rule,
        reviewedText: row.text,
        reviewedApplicant: item.applicantId || "",
      },
      history: [
        ...row.history,
        {
          id: crypto.randomUUID(),
          changedAt: new Date().toISOString(),
          changedBy: item.responsible || "Пользователь",
          fromStatus: row.status,
          toStatus: next,
          comment: row.statusBasis,
        },
      ],
    });
  const currentDocuments = [
    ...new Map(
      item.documentVersions.map((entry) => [entry.documentId, entry]),
    ).values(),
  ];
  const addGapChecklist = () => {
    const existing = new Set(item.checklist.map((entry) => entry.text));
    const created = item.requirements
      .filter(
        (entry) =>
          entry.mandatory &&
          entry.status !== "Подтверждено" &&
          entry.status !== "Неприменимо",
      )
      .filter((entry) => !existing.has(entry.text))
      .map((entry) => ({
        ...emptyChecklist(),
        text: entry.text,
        responsible: entry.responsible,
        dueDate: entry.internalDeadline,
      }));
    onChange({ ...item, checklist: [...item.checklist, ...created] });
  };
  return (
    <>
      <RuleProposals item={item} onChange={onChange} />
      <div className="inline-heading">
        <div>
          <h3>Матрица требований и доказательств</h3>
          <p>
            Факт, правило и ручная оценка сохраняются отдельно от предложений
            разбора.
          </p>
        </div>
        <div className="button-row">
          <button
            className="secondary small"
            type="button"
            onClick={() => replace([...item.requirements, emptyRequirement()])}
          >
            Добавить требование
          </button>
          <button
            className="secondary small"
            type="button"
            onClick={addGapChecklist}
          >
            Пробелы в чек-лист
          </button>
        </div>
      </div>
      {item.requirements.map((row) => (
        <RequirementFold key={row.id} row={row}>
          <div className="form-grid">
            <label>
              Категория
              <input
                value={row.category}
                onChange={(event) =>
                  update(row.id, { category: event.target.value })
                }
              />
            </label>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={row.mandatory}
                onChange={(event) =>
                  update(row.id, { mandatory: event.target.checked })
                }
              />{" "}
              Обязательное
            </label>
            <label className="wide">
              Точная формулировка
              <textarea
                rows={2}
                value={row.text}
                onChange={(event) =>
                  update(row.id, { text: event.target.value })
                }
              />
            </label>
            <label>
              Статус
              <select
                value={row.status}
                onChange={(event) =>
                  changeStatus(
                    row,
                    event.target.value as ProcurementRequirement["status"],
                  )
                }
              >
                {complianceStatuses.map((status) => (
                  <option key={status}>{status}</option>
                ))}
              </select>
            </label>
            <label>
              Вид подтверждения
              <select
                value={row.evidenceKind}
                onChange={(event) =>
                  update(row.id, {
                    status: "Требует уточнения",
                    rule: row.rule && {...row.rule,proofIds:[],staffProof:undefined,reviewedText:undefined,reviewedApplicant:undefined},
                    evidenceKind: event.target
                      .value as ProcurementRequirement["evidenceKind"],
                  })
                }
              >
                {evidenceKinds.map((kind) => (
                  <option key={kind}>{kind}</option>
                ))}
              </select>
            </label>
            <label className="wide">
              Основание статуса
              <input
                value={row.statusBasis}
                onChange={(event) =>
                  update(row.id, { statusBasis: event.target.value })
                }
              />
            </label>
            <label className="wide">
              Источник / пункт документа
              <input
                value={row.source}
                onChange={(event) =>
                  update(row.id, { source: event.target.value })
                }
              />
            </label>
            <label>
              Ответственный
              <input
                value={row.responsible}
                onChange={(event) =>
                  update(row.id, { responsible: event.target.value })
                }
              />
            </label>
            <label>
              Внутренний срок
              <input
                type="date"
                value={row.internalDeadline}
                onChange={(event) =>
                  update(row.id, { internalDeadline: event.target.value })
                }
              />
            </label>
            <label>
              Срок действия
              <input
                type="date"
                value={row.expiresDate}
                onChange={(event) =>
                  update(row.id, { expiresDate: event.target.value })
                }
              />
            </label>
            <label className="wide">
              Вопрос заказчику
              <input
                value={row.question}
                onChange={(event) =>
                  update(row.id, { question: event.target.value })
                }
              />
            </label>
            <label className="wide">
              Замечания
              <textarea
                rows={2}
                value={row.comments}
                onChange={(event) =>
                  update(row.id, { comments: event.target.value })
                }
              />
            </label>
            <label className="wide">
              Связать с текущей версией документа
              <select
                defaultValue=""
                onChange={(event) => {
                  const version = item.documentVersions
                    .filter((entry) => entry.documentId === event.target.value)
                    .slice(-1)[0];
                  if (!version) return;
                  const first = version.fragments.find((fragment) =>
                    fragment.text.trim(),
                  );
                  update(row.id, {
                    evidenceLinks: [
                      ...row.evidenceLinks,
                      {
                        id: crypto.randomUUID(),
                        kind: "Документ",
                        documentId: version.documentId,
                        versionId: version.versionId,
                        sourceSha256: version.sha256,
                        locator: first?.locator || "Документ целиком",
                        excerpt:
                          first?.text.slice(0, 500) ||
                          "Текстовый слой отсутствует",
                        capturedAt: new Date().toISOString(),
                        capturedBy: item.responsible || "Пользователь",
                        stale: false,
                      },
                    ],
                  });
                  event.target.value = "";
                }}
              >
                <option value="">Выберите документ…</option>
                {currentDocuments.map((version) => (
                  <option key={version.documentId} value={version.documentId}>
                    {version.fileName}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <RuleEditor
            liveStaff={liveStaff} liveContracts={liveContracts}
            item={item}
            row={row}
            change={(patch) => update(row.id, patch)}
            select={select}
          />
          <div className="snapshot-list">
            {row.evidenceLinks.map((evidence) => (
              <div key={evidence.id}>
                <span>
                  <strong>
                    {evidence.stale ? "Устарело · " : ""}
                    {evidence.locator || evidence.kind}
                  </strong>
                  <small>
                    {evidence.excerpt}
                    <br />
                    SHA-256 {evidence.sourceSha256 || "—"}
                  </small>
                </span>
                <button
                  type="button"
                  className="secondary small"
                  onClick={() =>
                    update(row.id, {
                      evidenceLinks: row.evidenceLinks.filter(
                        (e) => e.id !== evidence.id,
                      ),
                      status: "Требует уточнения",
                    })
                  }
                >
                  Снять связь
                </button>
              </div>
            ))}
          </div>
          <button
            className="link-button danger"
            type="button"
            onClick={() =>
              replace(item.requirements.filter((entry) => entry.id !== row.id))
            }
          >
            Удалить требование
          </button>
        </RequirementFold>
      ))}
    </>
  );
}
