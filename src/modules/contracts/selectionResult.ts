import {
  basisCents,
  contractEvidence,
  coverage,
  convertedCents,
  signatureDate,
  inPeriod,
  amountNames,
  taxNames,
  type ExperienceRules,
  type Entry,
  type AmountBasis,
  type ExperienceUnit,
  type CoveredPart,
} from "./evidence";
import { cents, effectiveAmount } from "./validation";

export interface SelectionRules extends ExperienceRules {
  unit: ExperienceUnit;
  maxAmount?: number;
  strictMax?: boolean;
  requiredCount?: number;
  totalThreshold?: number;
  strictTotal?: boolean;
  byRow?: boolean;
}
type Candidate = {
  id: string;
  frame: string;
  part: string;
  group: string;
  amount: number;
  acts: CoveredPart[];
};
function keyFor({ id, payload: c }: Entry) {
  const linked = !!c.performingLegalEntityId && !!c.customerCompanyId;
  const frame = JSON.stringify(
    linked && c.frameId ? [c.performingLegalEntityId, c.customerCompanyId, c.frameId] : [id],
  );
  const project =
    linked && c.projectId
      ? JSON.stringify([c.performingLegalEntityId, c.customerCompanyId, c.projectId])
      : "";
  return { frame, project, task: JSON.stringify([frame, c.assignmentId || ""]) };
}
function thresholdReasons(value: number, r: SelectionRules) {
  const minimum = cents(r.minAmount ?? 0),
    maximum = cents(r.maxAmount ?? 0);
  if (minimum === null || maximum === null) return ["Проверьте границы стоимости."];
  const short = minimum + (r.strict ? 1 : 0) - value;
  if (short > 0) return ["До минимума не хватает " + (short / 100).toLocaleString("ru-RU") + " ₽."];
  if (maximum && (r.strictMax ? value >= maximum : value > maximum))
    return ["Превышена верхняя граница стоимости."];
  return [];
}
function addTo<K, V>(m: Map<K, V[]>, key: K, value: V) {
  const group = m.get(key);
  if (group) group.push(value);
  else m.set(key, [value]);
}
function grouped(
  records: readonly Entry[],
  rules: SelectionRules,
  universe: readonly Entry[],
  confirmed: boolean,
) {
  const { unit, amountBasis: basis = "full" } = rules;
  const parents = new Set<string>(),
    tasks = new Set<string>();
  for (const entry of universe) {
    const c = entry.payload,
      { frame, task } = keyFor(entry);
    if (c.assignmentId || c.milestoneId) parents.add(frame);
    if (c.milestoneId) tasks.add(task);
  }
  const reasons = new Map<string, string[]>(),
    candidates: Candidate[] = [];
  const reject = (id: string, ...issues: string[]) => {
    for (const issue of issues) if (!reasons.get(id)?.includes(issue)) addTo(reasons, id, issue);
  };
  const leaves = records.filter((entry) => {
    const { frame, task } = keyFor(entry),
      c = entry.payload;
    if ((!c.assignmentId && !c.milestoneId && parents.has(frame)) || (!c.milestoneId && tasks.has(task))) {
      reject(entry.id, "Отдельно учитываются дочерние работы. Цена родителя не суммируется.");
      return false;
    }
    return true;
  });
  const bases = new Set(leaves.map(({ payload: c }) => c.taxBase).filter(Boolean));
  const hasUnknown = leaves.some(({ payload: c }) => !c.taxBase);
  const target = rules.taxBase ?? (bases.size === 1 ? [...bases][0] : undefined);
  for (const entry of leaves) {
    const { id, payload: c } = entry;
    const { frame, project } = keyFor(entry);
    if (!c.taxBase && (confirmed || target || bases.size)) reject(id, "База цены не указана. Уточните НДС.");
    else if (c.taxBase && (c.taxBase !== target || !taxNames[c.taxBase]))
      reject(id, "Несопоставимая база НДС. Уточните условие закупки.");
    if (unit === "project" && !project) reject(id, "Не указан проект или идентификаторы сторон.");
    const proof = contractEvidence(c, {
      ...rules,
      minAmount: undefined,
      requirePayment: rules.requirePayment || basis === "paid",
    });
    if (confirmed && !proof.ready) reject(id, ...proof.reasons);
    const raw = basisCents(c, basis),
      price = cents(effectiveAmount(c));
    if (raw === null || (!c.checkedAmount && raw < 1000) || convertedCents(c, raw) === null)
      reject(id, "Нет подтверждённой стоимости в рублях.", ...proof.fxIssues);
    if (confirmed && (price === null || raw === null || raw <= 0 || raw > price))
      reject(id, "Проверьте основание «" + amountNames[basis] + "» и действующую цену.");
    if (reasons.has(id) || raw === null) continue;
    const parts = coverage(c, "act").parts;
    const byPeriod = rules.dateBasis === "act" || rules.dateBasis === "actDate";
    const eligible =
      byPeriod && (rules.endDateFrom || rules.endDateTo)
        ? parts.filter(({ doc }) =>
            inPeriod(
              rules.dateBasis === "act" ? signatureDate(doc) : doc.actDate,
              rules.endDateFrom,
              rules.endDateTo,
            ),
          )
        : parts;
    const split = (unit === "assignment" && !c.assignmentId) || (unit === "milestone" && !c.milestoneId);
    if (
      confirmed &&
      ((eligible.length !== parts.length && basis === "full") ||
        ((split || eligible.length !== parts.length) && basis !== "full" && basis !== "accepted"))
    ) {
      reject(id, "Не подтверждено распределение выбранного основания цены по актам в периоде.");
      continue;
    }
    const emit = (value: number, acts: CoveredPart[], assignment?: string, milestone?: string) => {
      if ((unit === "assignment" && !assignment) || (unit === "milestone" && !milestone)) {
        reject(id, "Уточните задание и этап для группировки.");
        return;
      }
      const amount = convertedCents(c, value);
      if (amount === null) {
        reject(id, "Невозможно сопоставить сумму.");
        return;
      }
      const task = JSON.stringify([frame, assignment || ""]);
      const part = JSON.stringify([task, milestone || ""]);
      const group =
        unit === "contract" ? frame : unit === "project" ? project : unit === "assignment" ? task : part;
      candidates.push({ id, frame, part, group, amount, acts });
    };
    if (split) {
      if (!eligible.length || !["accepted", "full"].includes(basis) || !proof.accepted) {
        reject(id, "Нет подтверждённой разбивки по заданиям и этапам.");
        continue;
      }
      const scoped = new Map<string, CoveredPart[]>();
      for (const a of eligible) addTo(scoped, JSON.stringify([a.assignmentId || "", a.milestoneId || ""]), a);
      for (const list of scoped.values())
        emit(
          list.reduce((v, a) => v + a.amount, 0),
          list,
          list[0].assignmentId,
          list[0].milestoneId,
        );
    } else
      emit(
        basis === "accepted" ? eligible.reduce((v, a) => v + a.amount, 0) : raw,
        eligible,
        c.assignmentId,
        c.milestoneId,
      );
  }
  // Reject conflicts before summation. A copy of one attachment is never additional work.
  const seen = new Map<string, Candidate>(),
    parts = new Map<string, Candidate[]>(),
    hashes = new Map<string, { frame: string; part: string; key: string; rules: string; id: string }[]>();
  const groupedCandidates = new Map<string, Candidate[]>();
  for (const item of candidates) {
    if (reasons.has(item.id)) continue;
    addTo(parts, item.part, item);
    if (!confirmed) continue;
    for (const a of item.acts) {
      const hash = a.doc.sha256!.toLowerCase();
      addTo(hashes, hash, {
        key: a.key,
        frame: item.frame,
        part: item.part,
        id: item.id,
        rules: JSON.stringify([
          a.doc.coveredAmount,
          a.doc.allocations?.length ? a.doc.allocations : [a.doc.assignmentId, a.doc.milestoneId],
        ]),
      });
    }
  }
  for (const entries of hashes.values()) {
    const keys = new Map<string, string>();
    if (
      entries.some((e) => {
        const prev = keys.get(e.key);
        keys.set(e.key, e.part);
        return (
          e.frame !== entries[0].frame ||
          e.rules !== entries[0].rules ||
          (prev !== undefined && prev !== e.part)
        );
      })
    )
      for (const e of entries)
        reject(e.id, "Один и тот же акт отнесён к разным работам. Сверьте распределение.");
  }
  for (const items of parts.values()) {
    if (items.some((x) => x.amount !== items[0].amount || x.group !== items[0].group)) {
      for (const x of items) reject(x.id, "Несогласованные суммы или связи у одного этапа.");
      continue;
    }
    for (const item of items) {
      if (reasons.has(item.id)) continue;
      if (seen.has(item.part)) {
        if (seen.get(item.part)!.id !== item.id) reject(item.id, "Повторная карточка одной работы.");
        continue;
      }
      seen.set(item.part, item);
      if (rules.byRow) {
        const errors = thresholdReasons(item.amount, rules);
        if (errors.length) {
          reject(item.id, ...errors);
          continue;
        }
      }
      addTo(groupedCandidates, item.group, item);
    }
  }
  const groups: { ids: string[]; total: number }[] = [],
    byRecord = new Map<string, number>();
  let total = 0,
    beforeThreshold = 0;
  for (const items of groupedCandidates.values()) {
    const groupAmount = items.reduce((sum, item) => sum + item.amount, 0);
    beforeThreshold += groupAmount;
    const errors =
      !Number.isSafeInteger(groupAmount) || !Number.isSafeInteger(groupAmount + total)
        ? ["Превышена точность денежного итога."]
        : rules.byRow
          ? []
          : thresholdReasons(groupAmount, rules);
    if (errors.length) {
      for (const item of items) reject(item.id, ...errors);
      continue;
    }
    total += groupAmount;
    for (const item of items) byRecord.set(item.id, (byRecord.get(item.id) ?? 0) + item.amount);
    groups.push({ ids: [...new Set(items.map((item) => item.id))], total: groupAmount / 100 });
  }
  const count = groups.length,
    limit = cents(rules.totalThreshold ?? 0),
    required = rules.requiredCount ?? 1;
  const meets =
    Number.isSafeInteger(required) &&
    count >= Math.max(1, required) &&
    limit !== null &&
    (rules.strictTotal ? total > limit : total >= limit);
  return {
    count,
    total: total / 100,
    groups,
    byRecord,
    reasons,
    excluded: [...reasons.keys()],
    acceptedIds: [...byRecord.keys()],
    beforeThreshold: Number.isSafeInteger(beforeThreshold) ? beforeThreshold / 100 : null,
    meets,
    taxBase: target,
    needsTaxReview: hasUnknown || bases.size > 1 || !!(rules.taxBase && !bases.has(rules.taxBase)),
  };
}
/** Potential amounts only, not a basis for bid admission or delivery. */
export function groupExperience(
  records: readonly Entry[],
  unit: ExperienceUnit,
  basis: AmountBasis = "full",
  rules: Omit<SelectionRules, "unit" | "amountBasis"> = {},
  universe = records,
) {
  return grouped(records, { ...rules, unit, amountBasis: basis }, universe, false);
}
export function calculateSelection(records: readonly Entry[], rules: SelectionRules, universe = records) {
  return grouped(records, rules, universe, true);
}
export type SelectionResult = ReturnType<typeof calculateSelection>;
