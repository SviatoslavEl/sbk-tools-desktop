import type { ContractData, ContractDocument } from "./types";
import type { CompanyCard } from "./companies";
import { cents, effectiveAmount, confirmedPaymentBase } from "./validation";

export type ExperienceUnit = "contract" | "assignment" | "project" | "milestone";
export type AmountBasis = "full" | "ourShare" | "eligible" | "accepted" | "paid";
export type DateBasis = "date" | "endDate" | "act" | "actDate" | "completion";
export type EvidenceStatus =
  "Готов" | "Нужен документ" | "Нужна проверка" | "Нельзя раскрывать" | "Не подходит";
export interface ExperienceRules {
  amountBasis?: AmountBasis;
  requireReview?: boolean;
  requireAssignment?: boolean;
  requiredDocuments?: string[];
  performingLegalEntityId?: string;
  requirePayment?: boolean;
  minAmount?: number;
  strict?: boolean;
  dateBasis?: DateBasis;
  endDateFrom?: string;
  endDateTo?: string;
  taxBase?: ContractData["taxBase"];
}
export type Entry = { id: string; payload: ContractData };

export const validDate = (day?: string): day is string =>
  !!day &&
  /^\d{4}-\d{2}-\d{2}$/.test(day) &&
  Number.isFinite(Date.parse(day)) &&
  new Date(day).toISOString().slice(0, 10) === day;
export function canDiscloseContract(c: ContractData) {
  return (
    c.disclosureAllowed === true &&
    c.discloseCustomer === true &&
    c.discloseNumber === true &&
    c.discloseAmount === true &&
    c.discloseSubject === true
  );
}
export function checkedDocument(d: ContractDocument) {
  return (
    !!d.relativePath?.trim() &&
    !!d.sha256 &&
    /^[a-f\d]{64}$/i.test(d.sha256) &&
    d.checkedHash === d.sha256 &&
    validDate(d.verifiedAt)
  );
}
export function superseded(c: Pick<ContractData, "documents">, d: ContractDocument) {
  return !!d.id && !!c.documents?.some((next) => next.replacesId === d.id);
}
export function fileApproved(c: ContractData, d: ContractDocument) {
  return c.discloseFiles === true && d.releaseApproved === true && checkedDocument(d) && !superseded(c, d);
}
export function canDiscloseDocument(c: ContractData, d: ContractDocument) {
  return canDiscloseContract(c) && fileApproved(c, d);
}
const signedByCustomer = (d: ContractDocument) =>
  (d.signedBy === "customer" || d.signedBy === "both") &&
  (d.signature === "edo" || d.signature === "verified");
export const isAct = (d: ContractDocument) => d.type === "Акт" || d.type === "УПД";
export function signatureDate(d: ContractDocument) {
  return validDate(d.customerSignedAt) && d.signatureSource?.trim() ? d.customerSignedAt : "";
}
function covers(c: ContractData, d: Pick<ContractDocument, "assignmentId" | "milestoneId">) {
  return (
    (!c.assignmentId || d.assignmentId === c.assignmentId) &&
    (!c.milestoneId || d.milestoneId === c.milestoneId)
  );
}
const scope = (d: Pick<ContractDocument, "assignmentId" | "milestoneId">) =>
  [d.assignmentId && "ТЗ " + d.assignmentId, d.milestoneId && "этап " + d.milestoneId]
    .filter(Boolean)
    .join(" · ");
const name = (d: ContractDocument) =>
  [
    d.type + " " + (d.documentNumber || d.name || d.id),
    scope(d),
    d.sha256 && "версия " + d.sha256.slice(0, 8),
  ]
    .filter(Boolean)
    .join(" · ");

export type CoveredPart = {
  doc: ContractDocument;
  amount: number;
  assignmentId?: string;
  milestoneId?: string;
  key: string;
};
function allocations(d: ContractDocument) {
  const full = cents(d.coveredAmount);
  if (full === null) return null;
  if (!d.allocations?.length)
    return [{ assignmentId: d.assignmentId, milestoneId: d.milestoneId, amount: full }];
  const parts = d.allocations.map((a) => ({ ...a, amount: cents(a.amount) ?? -1 }));
  const keys = new Set(parts.map((a) => JSON.stringify([a.assignmentId, a.milestoneId])));
  if (
    keys.size !== parts.length ||
    parts.some((a) => a.amount <= 0 || (!a.assignmentId && !a.milestoneId)) ||
    parts.reduce((sum, a) => sum + a.amount, 0) !== full
  )
    return null;
  return parts;
}
/** Only the current, independently verified version contributes. Amounts in kopecks. */
export function coverage(c: ContractData, kind: "payment" | "act") {
  const parts: CoveredPart[] = [],
    checks: string[] = [],
    denied: string[] = [];
  const hashes = new Map<string, string>(),
    numbers = new Map<string, string>();
  let ambiguous = false;
  for (const d of c.documents ?? []) {
    if ((kind === "payment" ? d.type !== "Платёж" : !isAct(d)) || superseded(c, d)) continue;
    const label = name(d);
    if (d.relativePath && !fileApproved(c, d))
      denied.push(label + " — нет разрешения на передачу этой версии файла.");
    if (!checkedDocument(d)) {
      checks.push(label + " — сверить вложение, версию и дату проверки.");
      continue;
    }
    if (kind === "act" && !signedByCustomer(d)) {
      checks.push(
        label +
          (d.signature === "scan"
            ? " — сверить подпись заказчика со скана с оригиналом или подтверждением ЭДО."
            : " — подтвердить подпись заказчика."),
      );
      continue;
    }
    const items = allocations(d);
    if (!items) {
      checks.push(label + " — сверить сумму и распределение по этапам.");
      continue;
    }
    const selected = items.filter((a) => covers(c, a));
    if (!selected.length) {
      checks.push(label + " — проверить привязку к " + (scope(c) || "договору") + ".");
      continue;
    }
    const hash = d.sha256!.toLowerCase();
    const fingerprint = JSON.stringify(
      items.map((i) => [i.assignmentId || "", i.milestoneId || "", i.amount]),
    );
    const number = d.documentNumber?.trim();
    if (
      (hashes.has(hash) && hashes.get(hash) !== fingerprint) ||
      (number && numbers.has(number) && numbers.get(number) !== hash)
    ) {
      ambiguous = true;
      checks.push(label + " — конфликт версий или привязки документа. Укажите исправленный экземпляр.");
      continue;
    }
    if (number) numbers.set(number, hash);
    if (hashes.has(hash)) continue;
    hashes.set(hash, fingerprint);
    for (const a of selected)
      parts.push({ ...a, doc: d, key: JSON.stringify([hash, a.assignmentId || "", a.milestoneId || ""]) });
  }
  const total = parts.reduce((sum, a) => sum + a.amount, 0);
  return {
    checks,
    denied,
    parts: ambiguous ? [] : parts,
    total: !ambiguous && parts.length && Number.isSafeInteger(total) ? total : null,
  };
}
export function acceptanceDate(c: ContractData) {
  const acts = coverage(c, "act");
  if (
    acts.total === null ||
    acts.total !== cents(effectiveAmount(c)) ||
    acts.parts.some((a) => !signatureDate(a.doc))
  )
    return "";
  return (
    acts.parts
      .map((a) => signatureDate(a.doc))
      .sort()
      .pop() || ""
  );
}
export function inPeriod(day: string | undefined, from?: string, to?: string) {
  return validDate(day) && (!from || day >= from) && (!to || day <= to);
}
export function matchesPeriod(c: ContractData, basis: string | undefined, from?: string, to?: string) {
  if (!from && !to) return true;
  if (basis === "act" || basis === "actDate")
    return coverage(c, "act").parts.some(({ doc }) =>
      inPeriod(basis === "act" ? signatureDate(doc) : doc.actDate, from, to),
    );
  return inPeriod(
    basis === "date" ? c.date : basis === "completion" ? acceptanceDate(c) : c.endDate,
    from,
    to,
  );
}
export function reachesThreshold(value: number, threshold: number, strict = false) {
  const n = cents(value),
    limit = cents(threshold);
  return n !== null && limit !== null && (strict ? n > limit : n >= limit);
}

export const amountNames = {
  full: "Действующая цена",
  ourShare: "Своя доля",
  eligible: "Подходящие работы",
  accepted: "Подтверждённая приёмка",
  paid: "Документальная оплата",
};
export const taxNames = { gross: "С НДС", net: "Без НДС", exempt: "НДС не начисляется" };
export const dateNames = {
  date: "Заключение",
  endDate: "Окончание работ",
  act: "Подписание акта заказчиком",
  actDate: "Составление акта",
  completion: "Полная приёмка",
};
export const unitNames = { contract: "Договор", assignment: "Задание", milestone: "Этап", project: "Проект" };
export function currencyIssues(c: ContractData) {
  if (!c.currency || !/^[A-Z]{3}$/.test(c.currency)) return ["Уточнить исходную валюту договора."];
  if (c.currency === "RUB") return [];
  const issues: string[] = [];
  if (
    !c.fxRate ||
    c.fxRate <= 0 ||
    !Number.isSafeInteger(Math.round(c.fxRate * 1e6)) ||
    Math.round(c.fxRate * 1e6) <= 0 ||
    Math.abs(c.fxRate * 1e6 - Math.round(c.fxRate * 1e6)) > 0.001
  )
    issues.push("Указать положительный курс с точностью до 6 знаков.");
  if (!Number.isSafeInteger(c.fxUnits ?? 1) || (c.fxUnits ?? 1) <= 0)
    issues.push("Уточнить единицу котировки.");
  if (!["rubPerUnit", "unitPerRub"].includes(c.fxDirection ?? "rubPerUnit"))
    issues.push("Уточнить направление курса.");
  if (!validDate(c.fxDate)) issues.push("Указать дату курса.");
  if (!c.fxSource?.trim()) issues.push("Указать источник курса.");
  return issues;
}
/** The legacy field was explicitly labelled 'Рублей за единицу'. */
export function convertedCents(c: ContractData, value: number | null) {
  if (value === null || !Number.isSafeInteger(value) || value < 0 || currencyIssues(c).length) return null;
  if (c.currency === "RUB") return value;
  const rate = BigInt(Math.round(c.fxRate! * 1e6)),
    units = BigInt(c.fxUnits ?? 1) * 1000000n;
  const [mul, div] = c.fxDirection === "unitPerRub" ? [units, rate] : [rate, units];
  const result = Number((BigInt(value) * mul + div / 2n) / div);
  return Number.isSafeInteger(result) ? result : null;
}
export function basisCents(c: ContractData, basis: AmountBasis = "full") {
  if (basis === "accepted" || basis === "paid")
    return coverage(c, basis === "accepted" ? "act" : "payment").total;
  return cents(
    basis === "full" ? effectiveAmount(c) : basis === "ourShare" ? c.ourShareAmount : c.eligibleAmount,
  );
}
export function experienceAmount(c: ContractData, basis: AmountBasis = "full") {
  const value = basisCents(c, basis);
  if (value === null || (!c.checkedAmount && value < 1000)) return null;
  return convertedCents(c, value);
}
export function contractEvidence(c: ContractData, rules: ExperienceRules = {}) {
  const price = cents(effectiveAmount(c));
  const acts = coverage(c, "act"),
    payments = coverage(c, "payment"),
    a = acts.total,
    p = payments.total;
  const amount = price === null || (!c.checkedAmount && price < 1000) ? null : price / 100;
  const acceptedAmount = a === null ? null : a / 100;
  const paidAmount = p === null ? null : p / 100;
  const accepted = price !== null && a === price,
    paid = price !== null && p === price && cents(c.paidAmount) === price && confirmedPaymentBase(c) === price;
  const missingAmount = amount === null ? null : Math.max(0, Math.round(amount * 100) - (a ?? 0)) / 100;
  const missing: string[] = [],
    checks: string[] = [],
    deny: string[] = [],
    out: string[] = [];
  const fxIssues = currencyIssues(c);
  const documents = (c.documents ?? []).filter((d) => !superseded(c, d));
  const signatureMissing = acts.parts.some((a) => !signatureDate(a.doc));
  const denyFiles = [...acts.denied, ...(rules.requirePayment ? payments.denied : [])];
  if (!canDiscloseContract(c)) deny.push("Запросить разрешение на раскрытие реквизитов.");
  if (!c.discloseFiles) denyFiles.push("Запросить разрешение на передачу файлов.");
  if (rules.performingLegalEntityId && rules.performingLegalEntityId !== c.performingLegalEntityId)
    out.push("Нужен исполнитель выбранного юрлица.");
  if (!c.number || !validDate(c.date) || !c.subject || !c.customerCompanyId || !c.performingLegalEntityId)
    checks.push("Уточнить реквизиты и привязку сторон по ID.");
  if (amount === null) checks.push("Сверить сомнительную сумму с первоисточником.");
  checks.push(...fxIssues);
  if (!["Выполнен", "Закрыт"].includes(c.stage)) out.push("Работы не завершены.");
  if (rules.minAmount !== undefined && amount !== null) {
    const value = experienceAmount(c);
    if (value !== null && !reachesThreshold(value / 100, rules.minAmount, rules.strict))
      out.push("Не достигнут порог стоимости.");
  }
  if (c.adjustedAmount != null && !c.checkedAmount) checks.push("Сверить действующую цену по допсоглашению.");
  if (!c.taxBase || !taxNames[c.taxBase]) checks.push("База цены не указана. Уточните НДС.");
  else if (rules.taxBase && c.taxBase !== rules.taxBase) checks.push("Уточнить базу НДС по условию закупки.");
  if (!matchesPeriod(c, rules.dateBasis, rules.endDateFrom, rules.endDateTo))
    out.push("Период не подтверждён.");
  const required = new Set(["Договор", ...(c.requiredDocuments ?? []), ...(rules.requiredDocuments ?? [])]);
  if (rules.requireReview) required.add("Отзыв");
  if (rules.requireAssignment || c.assignmentId) required.add("ТЗ");
  for (const type of required) {
    const files = documents.filter(
      (d) =>
        d.type === type &&
        (type === "Договор" ||
          covers(c, d) ||
          (type === "ТЗ" && d.assignmentId === c.assignmentId && !d.milestoneId)) &&
        d.relativePath,
    );
    if (!files.length) {
      missing.push("Приложить документ «" + type + "».");
      continue;
    }
    const verified = files.filter(
      (d) =>
        checkedDocument(d) &&
        (!["Договор", "Допсоглашение"].includes(type) || (d.signedBy === "both" && signedByCustomer(d))),
    );
    if (!verified.length) checks.push("Проверить версию и подписание документа «" + type + "».");
    if (!verified.some((d) => fileApproved(c, d)))
      denyFiles.push(...files.map((d) => name(d) + " — проверить и разрешить передачу этой версии файла."));
  }
  checks.push(...acts.checks);
  if (!accepted) {
    if (!documents.some((d) => isAct(d) && !!d.relativePath))
      missing.push("Приложить акт или УПД" + (scope(c) ? " · " + scope(c) : "") + ".");
    else if (a !== null && price !== null && a < price)
      missing.push("Приложить акты по неподтверждённому остатку.");
    else if (!acts.checks.length) checks.push("Сверить сумму, привязку и подпись заказчика в актах.");
  }
  if (rules.requirePayment && !paid) {
    if (!documents.some((d) => d.type === "Платёж" && !!d.relativePath))
      missing.push("Приложить платёжный документ.");
    checks.push(...payments.checks, "Сверить документальную и фактическую оплату.");
  }
  const dateNotes = acts.parts
    .filter((a) => !signatureDate(a.doc))
    .map((a) => name(a.doc) + " — Дата подписи не подтверждена. Укажите дату и источник.");
  // An accepted-work criterion can use just the dated acts in its window.
  // Never apply that shortcut to an entire agreed price or to final completion.
  const scopedAcceptance =
    rules.amountBasis === "accepted" &&
    rules.dateBasis === "act" &&
    !!(rules.endDateFrom || rules.endDateTo) &&
    acts.parts.some((a) => inPeriod(signatureDate(a.doc), rules.endDateFrom, rules.endDateTo));
  if (!scopedAcceptance && (rules.dateBasis === "act" || rules.dateBasis === "completion"))
    checks.push(...dateNotes);
  deny.push(...denyFiles);
  const status: EvidenceStatus = deny.length
    ? "Нельзя раскрывать"
    : out.length
      ? "Не подходит"
      : missing.length
        ? "Нужен документ"
        : checks.length
          ? "Нужна проверка"
          : "Готов";
  const reasons = [...new Set([...deny, ...out, ...missing, ...checks, ...dateNotes])];
  return {
    status,
    reasons,
    missing,
    checks,
    deny,
    denyFiles,
    out,
    signatureMissing,
    fxIssues,
    missingAmount,
    complete: !missing.length,
    needsCheck: !!checks.length || signatureMissing,
    applicable: !out.length,
    fieldsAllowed: canDiscloseContract(c),
    filesAllowed: !denyFiles.length,
    ready: status === "Готов",
    accepted,
    paid,
    amount,
    acceptedAmount,
    paidAmount,
  };
}

export function eligibleLicense(
  company: CompanyCard,
  ownerId: string,
  scope: string,
  points: string[],
  date: string,
) {
  if (
    !ownerId ||
    company.archived ||
    company.accessDenied ||
    company.id !== ownerId ||
    !validDate(date) ||
    !scope.trim()
  )
    return false;
  return !!company.documents?.some(
    (d) =>
      d.type === "Лицензия" &&
      d.ownerId === ownerId &&
      d.licenseScope?.trim().toLowerCase() === scope.trim().toLowerCase() &&
      points.every((point) => d.clauses?.includes(point)) &&
      !!d.relativePath &&
      !!d.sha256 &&
      /^[a-f0-9]{64}$/i.test(d.sha256) &&
      d.sha256 === d.checkedHash &&
      validDate(d.issuedAt) &&
      d.issuedAt <= date &&
      (d.indefinite || (validDate(d.expiresAt) && d.expiresAt >= date)),
  );
}
export { groupExperience } from "./selectionResult";
