import { procurementDeadline } from "./deadlines";
import type { ProcurementData } from "./types";
import type { Invitation } from "./sources";

type Evidence = Pick<
  Invitation,
  | "procedureId"
  | "customer"
  | "platform"
  | "lot"
  | "sourceUrl"
  | "submissionDeadline"
>;
/** Candidate pattern only. The keys are not identities and never trigger a merge. */
export function yearGap(item: Evidence, others: readonly Evidence[]) {
  const clean = (s?: string) =>
    (s ?? "").normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
  const day = item.submissionDeadline;
  if (!day || !item.procedureId || !clean(item.customer)) return [];
  return others.filter(
    (q) =>
      q !== item &&
      q.submissionDeadline &&
      q.submissionDeadline !== day &&
      q.submissionDeadline.slice(4) === day.slice(4) &&
      q.procedureId &&
      clean(q.customer) === clean(item.customer) &&
      (!q.platform ||
        !item.platform ||
        clean(q.platform) === clean(item.platform)) &&
      (q.lot || item.lot || q.procedureId === item.procedureId),
  );
}
export function reviewDeadline(
  item: Evidence & { deadlineRaw?: string },
  others: readonly Evidence[],
  now = new Date(),
  status: ProcurementData["status"] = "Черновик",
) {
  const deadlines = yearGap(item, others);
  const review: string[] = [];
  if (item.deadlineRaw && !item.submissionDeadline)
    review.push("Дата не распознана. Сверьте с первоисточником.");
  const due = procurementDeadline(
    { ...item, submissionDeadline: item.submissionDeadline || "", status },
    now,
  );
  if (due.tone === "danger")
    review.push("Истёк срок подготовки заявки. Сверьте статус подачи.");
  if (deadlines.length)
    review.push(
      "Совпадают день и месяц при разных годах. Сверьте сроки связанных процедур. " +
        deadlines
          .slice(0, 8)
          .map((q) =>
            [q.procedureId, q.lot && "лот " + q.lot, q.submissionDeadline]
              .filter(Boolean)
              .join(" · "),
          )
          .join(", "),
    );
  return review;
}

export function deadlineOrigin(p: ProcurementData) {
  const m =
    p.correspondence?.find(
      (s) => s.submissionDeadline === p.submissionDeadline,
    ) ?? p.invitation;
  return [
    "Процедура " + (p.procedureId || "не указана"),
    "лот " + (p.lot || "не указан"),
    m?.deadlineRaw,
    m?.submissionDeadline && "распознано " + m.submissionDeadline,
    m?.kind === "Таблица" && m.messageId,
    p.sourceUrl || m?.sourceUrl,
  ]
    .filter(Boolean)
    .join(" · ");
}
