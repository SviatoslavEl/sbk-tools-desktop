import { useState } from "react";
import {
  getWorkspaceInfo,
  listRecords,
  saveRecord,
  type StoredRecord,
} from "../../lib/storage";
import { defaultRule, verifiedExperience } from "../procurement/assessment";
import { snapshotDifferences } from "../procurement/snapshotComparison";
import { markSignificantChange } from "../procurement/domain";
import {
  emptyRequirement,
  normalizeProcurement,
  type ProcurementData,
} from "../procurement/types";
import { checkedRecords, selectionSummary } from "./selectionReport";
import {
  calculateSelection,
  type SelectionRules,
  type SelectionResult,
} from "./selectionResult";
import type { ContractData } from "./types";

type Deal = StoredRecord<ContractData>;
type Tender = StoredRecord<ProcurementData>;
const editable = (p: ProcurementData) =>
  ["Черновик", "Подготовка"].includes(p.status);
const changed =
  "Подбор или права изменились. Обновите реестр и повторите выбор.";

/** Attach as a new requirement. Previous criteria and submitted snapshots stay intact. */
export function includeSelection(
  p: ProcurementData,
  records: Deal[],
  rules: SelectionRules,
  shown: SelectionResult,
  now: string,
) {
  if (!editable(p)) throw Error("Выберите черновик или закупку в подготовке.");
  if (!records.length || !shown.count)
    throw Error("Нет подтверждённых единиц для переноса.");
  const saved = normalizeProcurement({ ...p });
  const proofIds: string[] = [];
  const experience = [...saved.experience];
  for (const record of records) {
    if (!shown.byRecord.has(record.id)) continue;
    const existing = experience.find((l) => l.sourceId === record.id);
    if (
      existing &&
      snapshotDifferences(existing.snapshot, record.payload)?.length !== 0
    )
      throw Error(
        "В закупке другая версия договора. Сверьте её в разделе «Опыт и команда».",
      );
    const link = existing ?? {
      id: crypto.randomUUID(),
      sourceModule: "contract-experience" as const,
      sourceId: record.id,
      title: record.title,
      capturedAt: now,
      snapshot: structuredClone(record.payload) as unknown as Record<
        string,
        unknown
      >,
    };
    if (!existing) experience.push(link);
    proofIds.push(link.id);
  }
  const normalized = {
    ...rules,
    amountBasis: rules.amountBasis ?? "full",
    taxBase: rules.taxBase ?? shown.taxBase,
  };
  const requirement = {
    ...emptyRequirement(),
    text: "Опыт по договорам · " + selectionSummary(normalized),
    evidenceKind: "Опыт" as const,
    category: "Опыт",
    source: "",
    status: "Требует уточнения" as const,
    rule: {
      ...defaultRule(),
      proofIds,
      // These inputs are editable on the requirement itself. A second copy
      // would silently restore a minimum or a period after the user cleared it.
      experienceRules: {
        ...normalized,
        minAmount: undefined,
        requiredCount: undefined,
        endDateFrom: undefined,
        endDateTo: undefined,
        strictTotal: undefined,
      },
      strict: rules.strictTotal,
      requiredCount: rules.requiredCount,
      perUnit: rules.minAmount,
      periodFrom: rules.endDateFrom,
      periodTo: rules.endDateTo,
    },
  };
  const next = markSignificantChange({
    ...saved,
    experience,
    requirements: [...saved.requirements, requirement],
  });
  const check = verifiedExperience(next, requirement)?.result;
  if (!p.applicantId)
    throw Error("Сначала выберите юрлицо участника в закупке.");
  if (
    !check ||
    check.total !== shown.total ||
    check.count !== shown.count ||
    check.meets !== shown.meets ||
    [...shown.byRecord].some(([id, n]) => check.byRecord.get(id) !== n)
  )
    throw Error(
      "Проверьте юрлицо и основания суммы. Итог в закупке отличается от подбора.",
    );
  return next;
}

export function SaveBidSelection({
  picked,
  rules,
  result,
  readOnly,
}: {
  picked: Deal[];
  rules: SelectionRules;
  result: SelectionResult;
  readOnly: boolean;
}) {
  const [bids, setBids] = useState<Tender[]>();
  const [id, select] = useState("");
  const [busy, wait] = useState(false);
  const [message, tell] = useState("");
  async function act() {
    if (readOnly || busy) return;
    wait(true);
    tell("");
    try {
      if (!(await getWorkspaceInfo()).editor)
        throw Error("Для записи необходим режим редактора.");
      const available = (
        await listRecords<ProcurementData>("procurement")
      ).filter((b) => editable(b.payload) && !b.archived);
      if (!bids) {
        setBids(available);
        return;
      }
      const bid = bids.find((b) => b.id === id);
      if (
        !bid ||
        !available.some((b) => b.id === id && b.updatedAt === bid.updatedAt)
      )
        throw Error("Закупка изменилась. Выберите её заново.");
      const current = await listRecords<ContractData>("contract-experience");
      const records = checkedRecords(picked, current, result.acceptedIds);
      const recalculated = calculateSelection(records, rules, current);
      if (
        recalculated.total !== result.total ||
        recalculated.count !== result.count ||
        [...result.byRecord].some(
          ([key, value]) => recalculated.byRecord.get(key) !== value,
        )
      )
        throw Error(changed);
      const next = includeSelection(
        bid.payload,
        records,
        rules,
        result,
        new Date().toISOString(),
      );
      await saveRecord("procurement", bid.title, next, bid.id, bid.updatedAt);
      tell(
        "Сохранено в «" +
          bid.title +
          "». В требованиях укажите источник и проверьте допуск.",
      );
      setBids(undefined);
      select("");
    } catch (e) {
      tell(
        e instanceof Error
          ? e.message
          : "Не удалось сохранить подбор. Проверьте доступ и версию закупки.",
      );
    } finally {
      wait(false);
    }
  }
  if (readOnly) return null;
  return (
    <section className="experience-options">
      {bids && (
        <>
          <label>
            Закупка
            <select
              disabled={busy}
              value={id}
              onChange={(e) => select(e.target.value)}
            >
              <option value="">
                {bids.length ? "Выберите закупку" : "Нет закупок в подготовке"}
              </option>
              {bids.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.title}
                </option>
              ))}
            </select>
          </label>
          <p>
            В новое требование войдут только зачтённые работы · {result.count}{" "}
            ед. на {result.total.toLocaleString("ru-RU")} ₽. Допуск проверяется
            отдельно.
          </p>
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => {
              setBids(undefined);
              select("");
              tell("");
            }}
          >
            Отмена
          </button>
        </>
      )}
      <button
        type="button"
        className="secondary"
        disabled={busy || !result.count || (!!bids && !id)}
        onClick={() => void act()}
      >
        {bids
          ? "Добавить требование и снимки договоров"
          : "Сохранить подбор в закупку"}
      </button>
      {message && <p role="status">{message}</p>}
    </section>
  );
}
