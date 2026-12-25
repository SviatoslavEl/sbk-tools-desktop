import { useState } from "react";
import { chooseDirectory, chooseSavePath } from "../../lib/files";
import { invoke } from "../../lib/networkDiagnostics";
import type { LiveStaff } from "./staffProof";
import { currentVersion, staleCondition, criterion } from "./assessment";
import { applicationCompleteness, markSignificantChange } from "./domain";
import { newestProcurementDocuments } from "./participationCoverage";
import {
  emptyChecklist,
  type ChecklistItem,
  type ProcurementData,
} from "./types";
import type { ProcurementSection } from "./workflow";

export function packageIssues(item: ProcurementData, liveStaff?:LiveStaff, liveContracts?:import("./assessment").LiveContracts) {
  const issues: string[] = [];
  const selected = item.checklist.filter((r) => r.includeInPackage);
  if (!selected.length) issues.push("Выберите документы для выдачи.");
  for (const entry of item.checklist) {
    if (!entry.includeInPackage && !entry.mandatory) continue;
    const doc = currentVersion(item, entry.fileVersionId);
    if (
      !doc ||
      !entry.done ||
      !entry.includeInPackage ||
      entry.validation.trim() ||
      !entry.approvedBy.trim() ||
      entry.approvedHash !== doc.sha256 ||
      entry.reviewedRevision !== item.revision
    )
      issues.push(
        (entry.text || "Без названия") +
          " · проверьте актуальную версию и подтвердите выдачу",
      );
  }
  for (const r of item.requirements) {
    if (r.status==="Неприменимо")continue;
    if (staleCondition(item, r, liveStaff,liveContracts)) issues.push(r.text + " · устарело основание");
    else if(r.mandatory&&["Опыт","Сотрудник"].includes(r.evidenceKind)){
      const evaluated=criterion(item,r,liveStaff,liveContracts);
      if(!evaluated.confirmed)issues.push(r.text+" · "+evaluated.reason);
    }
  }
  return issues;
}

export function BidPackage({
  liveStaff, liveContracts,
  item,
  id,
  stamp,
  dirty,
  readOnly,
  onChange,
  navigate,
}: {
  item: ProcurementData;
  liveStaff?:LiveStaff, liveContracts?:import("./assessment").LiveContracts;
  id?: string;
  stamp?: string;
  dirty: boolean;
  readOnly: boolean;
  onChange: (p: ProcurementData) => void;
  navigate: (t: ProcurementSection) => void;
}) {
  const [message, tell] = useState(""),
    [busy, wait] = useState(false);
  const versions = newestProcurementDocuments(item);
  const missing = packageIssues(item,liveStaff,liveContracts);
  const ready = applicationCompleteness(item,liveStaff,liveContracts).ready && missing.length === 0;
  const update = (row: ChecklistItem, patch: Partial<ChecklistItem>) => {
    if (readOnly || busy) return;
    const next = {
      ...item,
      checklist: item.checklist.map((c) =>
        c.id !== row.id
          ? c
          : {
              ...c,
              approvedHash: undefined,
              reviewedRevision: undefined,
              ...patch,
            },
      ),
    };
    onChange(next);
    tell("");
  };
  const make = () => {
    const entries = item.requirements.filter(
      (r) =>
        r.status !== "Неприменимо" &&
        !item.checklist.some(
          (c) => c.requirementId === r.id || c.text === r.text,
        ),
    );
    onChange(
      markSignificantChange({
        ...item,
        checklist: [
          ...item.checklist,
          ...entries.map((r) => ({
            ...emptyChecklist(),
            requirementId: r.id,
            text: r.text,
            mandatory: r.mandatory,
            documentKind: r.evidenceKind,
            responsible: r.responsible,
            dueDate: r.internalDeadline,
          })),
        ],
      }),
    );
  };
  const publish = async (zip: boolean) => {
    if (!id || !stamp || busy || dirty || readOnly) return;
    wait(true);
    tell("");
    try {
      const title = ready ? "Заявка" : "Рабочий комплект";
      const chosen = zip
        ? await chooseSavePath(title, title + ".zip", ["zip"])
        : await chooseDirectory("Где создать новую папку");
      if (!chosen) return;
      const path = zip ? chosen : chosen + "/" + title + "-" + Date.now();
      const count = await invoke<number>("export_bid_bundle", {
        path,
        id,
        stamp,
        zip,
      });
      tell(
        title +
          " · файлов " +
          count +
          ". Опись проверена. Подача не выполнялась.",
      );
    } catch (e) {
      tell(String(e));
    } finally {
      wait(false);
    }
  };
  return (
    <section className="bid-rule">
      <h3>Комплект для заказчика</h3>
      <p>
        Проверьте содержимое каждого файла, включая подписи, скрытые листы и
        метаданные. В опись войдут только номера файлов и контрольные суммы.
        Служебные заметки остаются в СБК.
      </p>
      <div className="button-row">
        <button
          type="button"
          className="secondary"
          disabled={readOnly || busy}
          onClick={make}
        >
          Составить перечень из требований
        </button>
        <button
          type="button"
          className="secondary"
          onClick={() => navigate("s2:documents")}
        >
          Добавить файлы
        </button>
        <button
          type="button"
          className="secondary"
          onClick={() => navigate("checklist")}
        >
          Изменить перечень
        </button>
      </div>
      {item.checklist.map((row, i) => {
        const doc = currentVersion(item, row.fileVersionId);
        const approved =
          !!doc &&
          !!row.approvedHash &&
          doc.sha256 === row.approvedHash &&
          row.reviewedRevision === item.revision;
        return (
          <details key={row.id} className="bid-rule">
            <summary>
              {i + 1}. {row.text || "Без названия"} ·{" "}
              {row.mandatory ? "Обязательно" : "Дополнительно"} ·{" "}
              {approved ? "Проверено" : "К проверке"}
            </summary>
            <fieldset
              disabled={readOnly || busy}
              className="procurement-fields"
            >
              <div className="form-grid">
                <label>
                  Ответственный
                  <input
                    value={row.responsible}
                    onChange={(e) =>
                      update(row, { responsible: e.target.value })
                    }
                  />
                </label>
                <label>
                  Срок
                  <input
                    type="date"
                    value={row.dueDate}
                    onChange={(e) => update(row, { dueDate: e.target.value })}
                  />
                </label>
                <label>
                  Документ
                  <input
                    value={row.documentKind || ""}
                    onChange={(e) =>
                      update(row, { documentKind: e.target.value })
                    }
                  />
                </label>
                <label>
                  Подписание
                  <input
                    value={row.signing || ""}
                    onChange={(e) => update(row, { signing: e.target.value })}
                  />
                </label>
                <label>
                  Версия файла
                  <select
                    value={row.fileVersionId}
                    onChange={(e) =>
                      update(row, {
                        fileVersionId: e.target.value,
                        done: false,
                      })
                    }
                  >
                    <option value="">Не выбрана</option>
                    {versions.map((v) => (
                      <option key={v.versionId} value={v.versionId}>
                        {v.fileName} · {v.sha256.slice(0, 8)}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Основание
                  <select
                    value={row.linkedSnapshotId || ""}
                    onChange={(e) =>
                      update(row, { linkedSnapshotId: e.target.value })
                    }
                  >
                    <option value="">Без снимка</option>
                    {[
                      ...item.experience,
                      ...item.team,
                      ...item.calculations,
                    ].map((x) => (
                      <option key={x.id} value={x.id}>
                        {x.title}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Замечание
                  <input
                    value={row.validation}
                    onChange={(e) =>
                      update(row, { validation: e.target.value })
                    }
                  />
                </label>
                <label>
                  Проверил
                  <input
                    value={row.approvedBy}
                    onChange={(e) =>
                      update(row, { approvedBy: e.target.value })
                    }
                  />
                </label>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={row.mandatory}
                    onChange={(e) =>
                      update(row, { mandatory: e.target.checked })
                    }
                  />
                  Обязательный
                </label>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={!!row.includeInPackage}
                    onChange={(e) =>
                      update(row, {
                        includeInPackage: e.target.checked,
                        done: false,
                      })
                    }
                  />
                  Включить в пакет
                </label>
              </div>
              <p>
                {row.responsible || "Ответственный не назначен"} ·{" "}
                {row.dueDate || "Без срока"} ·{" "}
                {doc?.fileName || "Нет актуального файла"}
              </p>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  disabled={
                    !doc ||
                    !row.includeInPackage ||
                    !row.approvedBy.trim() ||
                    !!row.validation.trim()
                  }
                  checked={approved}
                  onChange={(e) =>
                    update(row, {
                      approvedHash: e.target.checked ? doc?.sha256 : undefined,
                      reviewedRevision: e.target.checked
                        ? item.revision
                        : undefined,
                      done: e.target.checked,
                    })
                  }
                />
                Содержимое и подписи проверены, эту версию разрешено передавать
                заказчику
              </label>
            </fieldset>
          </details>
        );
      })}
      {missing.length > 0 && (
        <details>
          <summary>Пропуски и запрос документов · {missing.length}</summary>
          <textarea
            rows={5}
            aria-label="Проект запроса"
            defaultValue={
              "Прошу предоставить или проверить документы.\n" +
              missing.join("\n")
            }
            key={missing.join("|")}
          />
        </details>
      )}
      <p>
        {ready
          ? "Готово к ручной проверке"
          : "Рабочий комплект · возможны пропуски"}
        . {dirty || !id ? "Сохраните закупку перед выгрузкой." : ""} Изменение
        требований требует повторной проверки.
      </p>
      <div className="button-row">
        {[false, true].map((zip) => (
          <button
            type="button"
            className="secondary"
            key={String(zip)}
            disabled={
              readOnly ||
              !id ||
              dirty ||
              busy ||
              !item.checklist.some(
                (c) =>
                  c.includeInPackage &&
                  c.done &&
                  c.reviewedRevision === item.revision,
              )
            }
            onClick={() => void publish(zip)}
          >
            {zip ? "Сохранить ZIP" : "Сохранить папку"}
          </button>
        ))}
      </div>
      {message && <p role="status">{message}</p>}
    </section>
  );
}
