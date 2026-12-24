import type {
  ProcurementData,
  ProcurementRequirement,
  SnapshotLink,
} from "./types";
import type { StoredRecord } from "../../lib/storage";
import { snapshotDifferences } from "./snapshotComparison";

export type Rule = {
  kind: "admission" | "points" | "price" | "execution";
  who: "applicant" | "team" | "partner";
  when: "submission" | "award" | "start";
  controlDate?: string;
  periodFrom?: string;
  periodTo?: string;
  dates?: string;
  max: number;
  method: "unknown" | "threshold" | "proportion" | "manual" | "scale";
  unit?: string;
  threshold?: number;
  strict?: boolean;
  perUnit?: number;
  requiredCount?: number;
  facts?: string;
  possible?: number;
  decimals?: number;
  scale?: string;
  license?: {
    owner: string;
    date: string;
    scope: string;
    points: string;
    id: string;
    sha256: string;
  };
  licenseScope?: string;
  licensePoints?: string;
  sourceVersion?: string;
  locator?: string;
  formula?: string;
  outcome?: "fail" | "pending";
  reviewedText?: string;
  proofIds?: string[];
  reviewedApplicant?: string;
};
export const defaultRule = (): Rule => ({
  kind: "admission",
  who: "applicant",
  when: "submission",
  max: 0,
  method: "unknown",
});
export function currentVersion(p: ProcurementData, id?: string) {
  const v = p.documentVersions.find((d) => d.versionId === id);
  return v &&
    p.documentVersions.filter((d) => d.documentId === v.documentId).slice(-1)[0]
      ?.versionId === v.versionId
    ? v
    : undefined;
}
export function staleCondition(
  p: ProcurementData,
  row: ProcurementRequirement,
) {
  const r = row.rule;
  const control =
    r?.controlDate ||
    (r?.when === "start"
      ? p.executionStartDate
      : r?.when === "submission"
        ? p.submissionDeadline
        : "");
  return (
    !!(
      r?.license &&
      (r.license.owner !== p.applicantId ||
        r.license.date !== control ||
        r.license.scope !== r.licenseScope ||
        r.license.points !== (r.licensePoints || ""))
    ) ||
    row.evidenceLinks.some(
      (e) => e.stale || (!!e.versionId && !currentVersion(p, e.versionId)),
    ) ||
    !!(r?.sourceVersion && !currentVersion(p, r.sourceVersion)) ||
    !!(r?.reviewedText && r.reviewedText !== row.text) ||
    !!(
      r?.reviewedApplicant !== undefined &&
      r.reviewedApplicant !== (p.applicantId || "")
    ) ||
    !!r?.proofIds?.some(
      (id) =>
        ![...p.team, ...p.experience, ...p.calculations].some(
          (link) => link.id === id,
        ),
    )
  );
}
export function freshLinks<T>(
  links: SnapshotLink[],
  current: StoredRecord<T>[],
) {
  return links.filter((link) => {
    const row = current.find((c) => c.id === link.sourceId && !c.archived);
    if (
      !row ||
      link.snapshot.disclosureAllowed !== true ||
      (row.payload as { disclosureAllowed?: boolean }).disclosureAllowed !==
        true
    )
      return false;
    if (
      Array.isArray(link.snapshot.documents) &&
      link.snapshot.documents.some((d) => d?.disclosureBlocked === true)
    )
      return false;
    return (
      snapshotDifferences(link.snapshot, row.payload as Record<string, unknown>)
        ?.length === 0
    );
  });
}
function amount(s: string) {
  const m = /^(\d+)(?:[.,](\d{1,2}))?$/.exec(
    s.trim().replace(/[\u00A0\u202F ]/g, ""),
  );
  if (!m) return NaN;
  const n = Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(n) ? n : NaN;
}
export function criterion(p: ProcurementData, row: ProcurementRequirement) {
  const r = row.rule ?? defaultRule();
  const stale = staleCondition(p, row);
  const control =
    r.controlDate ||
    (r.when === "submission"
      ? p.submissionDeadline
      : r.when === "start"
        ? p.executionStartDate
        : "");
  const expired = !!(row.expiresDate && control && row.expiresDate < control);
  const evidence =
    (row.evidenceKind !== "Лицензия" || !r.licenseScope || !!r.license) &&
    Boolean(
      r.license ||
      row.evidence.trim() ||
      row.evidenceLinks.length ||
      r.proofIds?.length,
    );
  const cited = Boolean(
    row.source.trim() || (r.sourceVersion && r.locator?.trim()),
  );
  const confirmed =
    r.outcome !== "fail" &&
    !stale &&
    !expired &&
    evidence &&
    cited &&
    row.status === "Подтверждено" &&
    (!row.expiresDate || !!control);
  const blocked =
    r.kind === "admission" &&
    !stale &&
    row.mandatory &&
    row.status !== "Неприменимо" &&
    (expired || (r.outcome === "fail" && cited && !!row.statusBasis.trim()));
  const max =
    r.kind === "points" || r.kind === "price" ? Math.max(0, r.max || 0) : 0;
  const values = (r.facts || "").trim().split(/[;\n]/).map(amount);
  const min = r.method === "manual" ? 0 : amount(String(r.perUnit ?? 0));
  const dates = (r.dates || "").split(/[;\n]/).map((t) => t.trim());
  const dated = r.method !== "manual" && !!(r.periodFrom || r.periodTo);
  const measured = values.filter(
    (x, i) =>
      x >= min &&
      (!dated ||
        (dates[i] &&
          /^\d{4}-\d{2}-\d{2}$/.test(dates[i]) &&
          Number.isFinite(Date.parse(dates[i])) &&
          new Date(dates[i]).toISOString().slice(0, 10) === dates[i] &&
          (!r.periodFrom || dates[i] >= r.periodFrom) &&
          (!r.periodTo || dates[i] <= r.periodTo))),
  );

  const sum = measured.reduce((a, b) => a + b, 0);
  const limit = r.method === "manual" ? 0 : amount(String(r.threshold ?? 0));
  const countOk =
    measured.length >= Math.max(1, r.requiredCount ?? 1) &&
    Number.isInteger(r.requiredCount ?? 1);
  let result: number | null = null;
  if (
    r.kind === "points" &&
    values.length &&
    values.every(Number.isFinite) &&
    Number.isSafeInteger(sum) &&
    Number.isFinite(min) &&
    Number.isFinite(limit)
  ) {
    if (
      r.method === "manual" &&
      values.length === 1 &&
      row.statusBasis.trim() &&
      sum <= max * 100
    )
      result = sum / 100;
    if (
      r.method === "threshold" &&
      (r.threshold != null || r.requiredCount != null)
    )
      result = countOk && (r.strict ? sum > limit : sum >= limit) ? max : 0;
    if (r.method === "proportion" && limit > 0)
      result = countOk ? Math.min(max, (max * sum) / limit) : 0;
    if (r.method === "scale" && r.scale?.trim()) {
      const pairs = r.scale.split(";").map((t) => t.split(":").map(amount));
      if (
        pairs.every((pair) => pair.length === 2 && pair.every(Number.isFinite))
      )
        result = countOk
          ? Math.min(
              max,
              Math.max(
                0,
                ...pairs.filter(([v]) => sum >= v).map(([, s]) => s / 100),
              ),
            )
          : 0;
    }
  }
  const factor = 10 ** Math.max(0, Math.min(4, Math.floor(r.decimals ?? 2)));
  const points =
    confirmed && !blocked && result !== null
      ? Math.min(max, Math.round((result + Number.EPSILON) * factor) / factor)
      : 0;
  const possible =
    r.kind === "price" || r.outcome === "fail" || blocked || stale
      ? 0
      : Math.min(Math.max(0, max - points), Math.max(0, r.possible ?? 0));
  const reason = stale
    ? "Изменилась редакция или основание"
    : blocked
      ? "Подтверждено несоответствие"
      : r.kind === "price"
        ? "Зависит от цен конкурентов"
        : !cited
          ? "Нет ссылки на условие"
          : !confirmed
            ? "Нужно подтвердить"
            : r.kind === "points" && result === null
              ? "Уточнить формулу или факты"
              : "Проверено";
  return {
    r,
    control,
    stale,
    blocked,
    confirmed: confirmed && !blocked,
    max,
    points,
    possible,
    reason,
    eligible: measured.length,
    sum: sum / 100,
    loss: r.kind === "price" ? 0 : Math.max(0, max - points - possible),
  };
}
export function assessment(p: ProcurementData) {
  const rows = p.requirements
    .filter((row) => row.status !== "Неприменимо")
    .map((row) => ({ row, ...criterion(p, row) }));
  const total = (field: "max" | "points" | "possible", price = false) =>
    Math.round(
      rows
        .filter((x) => !price || x.r.kind === "price")
        .reduce((n, x) => n + x[field], 0) * 10000,
    ) / 10000;
  const points = total("points"),
    price = total("max", true);
  const pending = rows.filter(
    (x) =>
      x.r.kind === "admission" && x.row.mandatory && !x.confirmed && !x.blocked,
  );
  const blockers = rows.filter((x) => x.blocked);
  return {
    rows,
    points,
    price,
    max: total("max"),
    possible: total("possible"),
    ceiling: Math.round((price + points) * 10000) / 10000,
    blockers,
    pending,
    admission: blockers.length
      ? "Есть препятствия"
      : pending.length ||
          !rows.some((x) => x.row.mandatory && x.r.kind === "admission") ||
          !p.applicantId
        ? "Требует проверки"
        : "Подтверждён",
    preliminary:
      !!p.intakeIssues?.length ||
      p.documentVersions.some(
        (v) =>
          currentVersion(p, v.versionId) && v.processingStatus !== "Обработан",
      ) ||
      rows.some(
        (x) =>
          x.stale ||
          (x.r.kind === "points" &&
            (!x.confirmed || x.reason === "Уточнить формулу или факты")),
      ),
  };
}
export function routeBarriers(
  p: ProcurementData,
  route: "own" | "hire" | "subcontract" | "collective" | "entity",
) {
  return assessment(p)
    .rows.filter((x) => x.row.mandatory && !x.confirmed)
    .map((x) => {
      const potential =
        route !== "own" &&
        x.r.who !== "applicant" &&
        x.r.when !== "submission" &&
        !x.blocked;
      return {
        text: x.row.text,
        potential,
        action:
          route === "entity"
            ? "Выберите другое юрлицо и проверьте его допуск и опыт заново"
            : potential
              ? "Проверить разрешение, договор и срок привлечения"
              : "Подтвердить требование к участнику в установленный срок",
      };
    });
}
