import { deadlineOrigin, reviewDeadline } from "../procurement/deadlineReview";
import { describeDifferences, snapshotDifferences } from "../procurement/snapshotComparison";
import { effectiveAmount } from "../contracts/validation";
import { currencyIssues, taxNames } from "../contracts/evidence";
import { staffProofChanged } from "../procurement/staffProof";
import type { StoredRecord } from "../../lib/storage";
import type { CompanyCard } from "../contracts/companies";
import type { ContractData } from "../contracts/types";
import { canDiscloseContract, contractEvidence } from "../contracts/evidence";
import type { StaffData } from "../staff/types";
import type { ProcurementData } from "../procurement/types";

export const moduleLabels = {
  contracts: "Договоры",
  staff: "Кадры",
  counterparties: "Контрагенты",
  procurement: "Закупки",
};
export type QualityTool = keyof typeof moduleLabels;
export interface QualityInput {
  contracts: StoredRecord<ContractData>[];
  staff: StoredRecord<StaffData>[];
  procurements: StoredRecord<ProcurementData>[];
  companies: CompanyCard[];
  /** A missing entry means this path has not been checked. */
  sizes: Map<string, number | null>;
}
type Level = "Критично" | "Уточнить" | "Ограничение";
interface Bid {
  id: string;
  name: string;
  owner: string;
  version: string;
}
export interface Finding {
  id: string;
  version: string;
  rule: string;
  level: Level;
  tool: QualityTool;
  recordId: string;
  title: string;
  field: string;
  entities: string[];
  owners: string[];
  bids: Bid[];
  value: string;
  source: string;
  impact: string;
  action: string;
}
export interface QualityFilters {
  tool?: string;
  level?: string;
  entity?: string;
  owner?: string;
  bid?: string;
}
export type Decision =
  { kind: "confirmed" } | { kind: "rejected"; reason: string } | { kind: "deferred"; until: string };
export type ReviewLedger = Record<string, Decision & { version: string; at: string }>;

export function reviewChanged(
  item: Finding,
  fresh: Finding,
  previous: ReviewLedger[string] | undefined,
  current: ReviewLedger[string] | undefined,
) {
  return (
    fresh.version !== item.version ||
    fresh.value !== item.value ||
    fresh.source !== item.source ||
    previous?.version !== current?.version ||
    previous?.at !== current?.at ||
    previous?.kind !== current?.kind ||
    (previous?.kind === "rejected" && current?.kind === "rejected" && previous.reason !== current.reason) ||
    (previous?.kind === "deferred" && current?.kind === "deferred" && previous.until !== current.until)
  );
}

export function classifyNumber(value: unknown, confirmedZero = false) {
  if (value == null || value === "") return "Нет сведений";
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return "Противоречие";
  if (value === 0) return confirmedZero ? "Подтверждён ноль" : "Ноль без подтверждения";
  return "Положительное значение";
}
export function checkInn(inn: string) {
  if (!/^(?:\d{10}|\d{12})$/.test(inn) || /^0+$/.test(inn)) return false;
  const valid = (weights: number[]) =>
    (weights.reduce((s, w, i) => s + w * Number(inn[i]), 0) % 11) % 10 === Number(inn[weights.length]);
  return inn.length === 10
    ? valid([2, 4, 10, 3, 5, 9, 4, 6, 8])
    : valid([7, 2, 4, 10, 3, 5, 9, 4, 6, 8]) && valid([3, 7, 2, 4, 10, 3, 5, 9, 4, 6, 8]);
}
function dateValid(day: string) {
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(day) &&
    Number.isFinite(Date.parse(day)) &&
    new Date(day).toISOString().slice(0, 10) === day
  );
}
export function decisionFor(ledger: ReviewLedger, item: Finding, today: string) {
  const d = ledger[item.id];
  if (!d || d.version !== item.version || (d.kind === "deferred" && d.until <= today)) return undefined;
  return d;
}
export function applyDecision(ledger: ReviewLedger, item: Finding, decision: Decision, today: string): ReviewLedger {
  if (decision.kind === "deferred" && (!dateValid(decision.until) || decision.until <= today))
    throw new Error("Выберите дату после сегодняшней.");
  if (decision.kind === "rejected" && !decision.reason.trim()) throw new Error("Укажите причину отклонения.");
  return { ...ledger, [item.id]: { ...decision, version: item.version, at: today } };
}
export function filterFindings(rows: Finding[], q: QualityFilters) {
  return rows.filter(
    (i) =>
      (!q.tool || i.tool === q.tool) &&
      (!q.level || i.level === q.level) &&
      (!q.entity || i.entities.includes(q.entity)) &&
      (!q.owner || i.owners.includes(q.owner)) &&
      (!q.bid || i.bids.some((b) => b.id === q.bid)),
  );
}
const distinct = (items: string[]) => [...new Set(items.filter(Boolean))];
const label = (n: unknown) =>
  typeof n === "number" ? n.toLocaleString("ru-RU", { maximumFractionDigits: 2 }) : String(n ?? "Нет сведений");
function duplicates<T>(items: T[], key: (item: T) => string) {
  const seen = new Set<string>(),
    repeated = new Set<string>();
  for (const item of items) {
    const k = key(item);
    if (!k) continue;
    if (seen.has(k)) repeated.add(k);
    seen.add(k);
  }
  return (item: T) => repeated.has(key(item));
}
type DocumentLink = { relativePath?: string; sizeBytes?: number; name?: string; fileName?: string };
function unavailable(doc: DocumentLink, sizes: QualityInput["sizes"]) {
  const path = doc.relativePath;
  if (!path) return "Не приложен оригинал";
  if (!sizes.has(path)) return "Доступность файла не проверена";
  const size = sizes.get(path);
  if (size == null) return "Файл отсутствует или недоступен";
  if (size === 0 || (doc.sizeBytes !== undefined && size !== doc.sizeBytes))
    return "Размер файла не совпадает с карточкой";
  return "";
}

export function analyseQuality(input: QualityInput, now = new Date()): Finding[] {
  const findings: Finding[] = [];
  const contracts = input.contracts.filter((r) => !r.archived);
  const staff = input.staff.filter((r) => !r.archived);
  const companies = input.companies.filter((c) => !c.archived && !c.accessDenied);
  const bids = input.procurements.filter((r) => !r.archived);
  const dependencies = new Map<string, Bid[]>();
  const known = new Set([
    ...contracts.map((r) => "contracts/" + r.id),
    ...staff.map((r) => "staff/" + r.id),
    ...companies.map((c) => "counterparties/" + c.id),
  ]);
  function link(tool: QualityTool, id: string, bid: Bid) {
    if (!id) return;
    const k = tool + "/" + id;
    const current = dependencies.get(k) ?? [];
    if (!current.some((b) => b.id === bid.id)) current.push(bid);
    dependencies.set(k, current);
  }
  for (const { id, payload: p, title, updatedAt } of bids) {
    const bid = { id, name: p.name || title, owner: p.responsible, version: updatedAt };
    link("procurement", id, bid);
    for (const s of p.experience ?? []) link("contracts", s.sourceId, bid);
    for (const s of p.team ?? []) link("staff", s.sourceId, bid);
    if (p.applicantId) link("counterparties", p.applicantId, bid);
    for (const r of p.requirements ?? [])
      for (const e of r.evidenceLinks ?? []) {
        const tool =
          e.kind === "Опыт"
            ? "contracts"
            : e.kind === "Сотрудник"
              ? "staff"
              : ["Компания", "Партнёр", "Лицензия"].includes(e.kind)
                ? "counterparties"
                : undefined;
        if (tool && e.sourceEntityId) link(tool, e.sourceEntityId, bid);
      }
  }
  for (const { id, payload: c } of contracts)
    for (const bid of dependencies.get("contracts/" + id) ?? []) {
      link("counterparties", c.customerCompanyId, bid);
      link("counterparties", c.performingLegalEntityId, bid);
    }

  function context(
    tool: QualityTool,
    recordId: string,
    title: string,
    updated: string,
    entities: string[],
    owner = "",
  ) {
    const related = dependencies.get(tool + "/" + recordId) ?? [];
    const owners = distinct([owner, ...related.map((b) => b.owner)]);
    const version = JSON.stringify([updated, related.map((b) => [b.id, b.version])]);
    function add(
      rule: string,
      level: Level,
      field: string,
      value: string,
      source: string,
      impact: string,
      action: string,
      subId = "",
      observation = "",
    ) {
      const id = JSON.stringify([tool, recordId, rule, subId]);
      findings.push({
        id,
        version: version + observation,
        rule,
        level,
        tool,
        recordId,
        title,
        entities: distinct(entities),
        owners,
        bids: related,
        field,
        value,
        source,
        impact,
        action,
      });
    }
    function documents(docs: DocumentLink[]) {
      docs.forEach((doc, i) => {
        const issue = unavailable(doc, input.sizes);
        if (issue) {
          const path = doc.relativePath;
          const size = path && input.sizes.has(path) ? input.sizes.get(path) : "unchecked";
          add(
            "evidence",
            "Критично",
            "Вложение",
            doc.name || doc.fileName || "Документ " + (i + 1),
            typeof size === "number" ? `${issue}. Файл · ${size} Б` : issue,
            "Документ не подтверждает требование.",
            "Сверить файл с оригиналом и прикрепить его в карточке.",
            String(i),
            path ? JSON.stringify(["size", size]) : "",
          );
        }
      });
    }
    function period(start: string, end: string, field = "Период", subId = "") {
      if ((start && !dateValid(start)) || (end && !dateValid(end)) || (start && end && start > end))
        add(
          "period",
          "Критично",
          field,
          `${start || "—"} — ${end || "—"}`,
          "Есть ошибочная дата или конец указан до начала.",
          "Период нельзя засчитать.",
          "Проверить даты в документе.",
          subId,
        );
    }
    return { add, documents, period };
  }

  const repeatedContract = duplicates(contracts, ({ payload: c }) =>
    c.number && c.customerCompanyId
      ? JSON.stringify([
          c.number.trim().toLowerCase(),
          c.customerCompanyId,
          c.performingLegalEntityId,
          c.date,
          c.assignmentId,
          c.milestoneId,
        ])
      : "",
  );
  for (const row of contracts) {
    const c = row.payload;
    const { add, documents, period } = context(
      "contracts",
      row.id,
      row.title || c.number,
      row.updatedAt,
      [c.performingLegalEntity],
      c.responsible,
    );
    const docs = c.documents ?? [];
    documents(docs);
    period(c.startDate, c.endDate);
    if (repeatedContract(row))
      add(
        "duplicate",
        "Уточнить",
        "Повтор договора",
        c.number,
        "Совпадают стороны, номер, дата и задание.",
        "Возможен двойной учёт.",
        "Сравнить карточки и приложения.",
      );
    if (!canDiscloseContract(c))
      add(
        "disclosure",
        "Ограничение",
        "Раскрытие",
        c.disclosureAllowed === false ? "Запрещено" : "Нет полного разрешения",
        "В карточке нет разрешения на все реквизиты.",
        "Внешнее использование ограничено.",
        "Уточнить допустимый состав у владельца.",
      );
    const amount = effectiveAmount(c);
    const fx=currencyIssues(c);
    if(fx.length)add("rate-source","Уточнить","Рублёвый эквивалент",label(amount)+" "+(c.currency||"валюта не указана"),fx.join(" "),"Не включается в рублёвый итог.","Сверить направление, единицу, курс, источник и дату.");
    const source = (c.notes || "").trim().slice(0, 300) || "Исходная формулировка не сохранена.";
    if (amount===null || (!c.checkedAmount && amount < 10))
      add(
        "amount",
        "Критично",
        "Сумма договора",
        label(amount) + " · " + classifyNumber(amount, c.checkedAmount),
        source,
        "Номер пункта или ТЗ мог попасть в цену. Сумму нельзя принимать без сверки.",
        "Сверить цену и валюту с подписанным договором.",
      );
    const quote = (c.notes || "").match(
      /(?:цена|сумма|стоимость)\s*(?:договора)?\s*[:=—-]?\s*(\d[\d \u00a0\u202f]*(?:[.,]\d{1,2})?)\s*(руб\.?|₽|eur|usd|€|\$)/iu,
    );
    if (quote) {
      const raw = Number(quote[1].replace(/\s/g, "").replace(",", "."));
      if (raw > 0 && amount!==null && amount > 0 && Math.max(amount / raw, raw / amount) >= 10)
        add(
          "scale",
          "Критично",
          "Порядок суммы",
          label(amount),
          quote[0],
          "Величины расходятся в 10 раз или больше.",
          "Проверить разделители и единицы измерения.",
        );
      const currency = /^(?:eur|€)$/i.test(quote[2]) ? "EUR" : /^(?:usd|\$)$/i.test(quote[2]) ? "USD" : "RUB";
      if (c.currency && c.currency.toUpperCase() !== currency)
        add(
          "currency",
          "Критично",
          "Валюта",
          c.currency,
          quote[0],
          "Валюта отличается от указанной в комментарии.",
          "Проверить валюту и дату курса.",
        );
    }
    if (!c.currency || !c.taxBase)
      add(
        "terms",
        "Уточнить",
        "Валюта и НДС",
        `${c.currency || "Валюта не указана"} · ${c.taxBase ? taxNames[c.taxBase] : "НДС не указан"}`,
        "Нет полных условий расчёта.",
        "Суммы могут оказаться несопоставимыми.",
        "Указать валюту и основу расчёта по договору.",
      );
    if (!c.ourShareAmount || c.ourShareAmount < 0 || amount===null || c.ourShareAmount > amount)
      add(
        "share",
        "Уточнить",
        "Собственная доля",
        label(c.ourShareAmount),
        `Договор · ${label(amount)}`,
        "Нельзя принять полную стоимость за собственный объём.",
        "Сверить долю по соглашению и актам.",
      );
    const proof = contractEvidence({ ...c, documents: docs.filter((d) => !unavailable(d, input.sizes)) });
    for (const [rule, field, messages] of [
      ["missing-proof","Нужен документ", proof.missing],
      ["verify-proof","Нужна проверка", proof.checks],
      ["file-disclosure","Передача файлов", proof.denyFiles]
    ] as const) if(messages.length) add(rule,rule==="file-disclosure"?"Ограничение":"Уточнить",field,
      "Принято · "+label(proof.acceptedAmount)+" "+(c.currency||"")+" · остаток · "+label(proof.missingAmount),
      messages.join(" "), "Требуется сверка для заявки.", "Открыть подтверждающие документы.");
    const note = (c.notes || "").match(/(?:акт[а-я]*|упд)\s+(?:есть|имеется|в\s+реестре|подписан)[^.!?\n]{0,100}/iu);
    if (!proof.accepted && (note || c.actsStatus?.includes("Подписаны") || ["Выполнен", "Закрыт"].includes(c.stage)))
      add(
        "acceptance",
        "Критично",
        "Приёмка",
        c.actsStatus || "Нет сведений",
        [note?.[0], "Принято · "+label(proof.acceptedAmount)+" "+(c.currency||""), "Не подтверждено · "+label(proof.missingAmount)].filter(Boolean).join(". "),
        "Полная приёмка не доказана.",
        "Проверить акт, подпись заказчика, этап и сумму.",
      );
    if (!proof.paid && (c.paymentStatus === "Полностью оплачено" || c.paidAmount > 0))
      add(
        "payment",
        "Уточнить",
        "Оплата",
        `${c.paymentStatus} · ${label(c.paidAmount)}`,
        `Платёжные документы · ${label(proof.paidAmount)}`,
        "Полную оплату подтвердить нельзя.",
        "Сверить документы и сумму отдельно от приёмки.",
      );
  }
  const repeatedStaff = duplicates(staff, ({ payload: s }) =>
    s.fullName && s.birthDate ? s.fullName.trim().toLowerCase() + "/" + s.birthDate : "",
  );
  for (const row of staff) {
    const s = row.payload;
    const { add, documents, period } = context(
      "staff",
      row.id,
      row.title || s.fullName,
      row.updatedAt,
      (s.organizationalAssignments ?? []).map((a) => a.legalEntity),
    );
    if (repeatedStaff(row))
      add(
        "duplicate",
        "Уточнить",
        "Возможный повтор",
        s.fullName,
        "Совпадают ФИО и дата рождения.",
        "Нельзя дважды учитывать специалиста.",
        "Сверить документы без автоматического объединения.",
      );
    for (const [rule, title, n, zero, source] of [
      ["experience", "Стаж", s.experienceYears, s.experienceConfirmedZero, s.experienceNotes],
      ["rate", "Ставка", s.hourlyRate, s.rateConfirmedZero, s.notes],
    ] as const) {
      if (!((Number.isFinite(n) && n > 0) || (n === 0 && zero)))
        add(
          rule,
          "Уточнить",
          title,
          classifyNumber(n, zero),
          source?.slice(0, 240) || "Нет подтверждения в карточке.",
          rule === "rate" ? "Стоимость работ неизвестна." : "Стаж нельзя подтвердить.",
          "Уточнить значение или подтвердить ноль в карточке.",
        );
    }
    if (!s.availableFrom || !s.availableTo)
      add(
        "availability",
        "Уточнить",
        "Доступность",
        `${s.availableFrom || "—"} — ${s.availableTo || "—"}`,
        s.status || "Нет сведений",
        "Доступность на весь срок не подтверждена.",
        "Запросить период участия и загрузку.",
      );
    period(s.availableFrom, s.availableTo, "Доступность");
    if (s.disclosureAllowed !== true)
      add(
        "disclosure",
        "Ограничение",
        "Раскрытие",
        s.disclosureAllowed === false ? "Запрещено" : "Нет сведений",
        "Нет разрешения на передачу данных.",
        "Документы нельзя включать в заявку.",
        "Запросить разрешение на передачу.",
      );
    documents(s.documents ?? []);
    (s.documents ?? []).forEach((d, i) => {
      if (d.category !== "certificate") return;
      period(d.issuedDate, d.expiresDate, d.name || "Сертификат", String(i));
      if ((d.unlimited && d.expiresDate) || (!d.unlimited && !d.expiresDate))
        add(
          "validity",
          "Уточнить",
          "Срок сертификата",
          d.name || "Без названия",
          d.expiresDate ? "Указаны и бессрочность, и дата окончания." : "Нет данных о сроке.",
          "Действие документа требует проверки.",
          "Сверить срок с оригиналом.",
          String(i),
        );
      if (d.disclosureBlocked)
        add(
          "blocked",
          "Ограничение",
          "Сертификат",
          d.name,
          "Передача запрещена в карточке.",
          "Документ недоступен для заявки.",
          "Проверить условия раскрытия.",
          String(i),
        );
    });
  }
  const visibleInn = (c: CompanyCard) => (c.restrictedFields?.includes("inn") ? "" : String(c.inn ?? "").trim());
  const requiredIds = new Set(bids.flatMap(({payload:p})=>[p.applicantId,...(p.requirements||[]).flatMap(r=>(r.evidenceLinks||[]).filter(e=>e.kind==="Компания").map(e=>e.sourceEntityId))]).filter(Boolean));
  for (const {id,payload:c} of contracts) if(dependencies.has("contracts/"+id)&&c.performingLegalEntityId)requiredIds.add(c.performingLegalEntityId);
  const kpp = (c:CompanyCard)=>c.restrictedFields?.includes("kpp") ? "" : c.kpp?.trim();
  const repeatedInn = (c:CompanyCard)=>!!visibleInn(c)&&companies.some(other=>other.id!==c.id && visibleInn(c)===visibleInn(other) &&
    !((c.legalType==="branch"||other.legalType==="branch")&&kpp(c)&&kpp(other)&&kpp(c)!==kpp(other)));
  for (const c of companies) {
    const name =
      (!c.restrictedFields?.includes("name") && c.name) ||
      (!c.restrictedFields?.includes("shortName") && c.shortName) ||
      "Карточка компании";
    const { add, documents } = context("counterparties", c.id, name, c.updatedAt, [name]);
    const inn = visibleInn(c);
    const required=requiredIds.has(c.id)||c.scope==="internal";
    if(required && c.legalType!=="foreign"){
      const reason=requiredIds.has(c.id)?"Заявитель или исполнитель в связанной закупке":"Внутреннее юрлицо. Сверьте роль и страну регистрации";
      if(c.restrictedFields?.includes("inn"))add("inn-access","Ограничение","ИНН","Доступ ограничен",reason,"Наличие ИНН не проверено.","Запросить проверку у уполномоченного сотрудника.");
      else if(!inn)add("missing-inn",requiredIds.has(c.id)?"Критично":"Уточнить","ИНН","Не заполнен",reason,"Нельзя подтвердить реквизиты участника.","Уточнить тип регистрации и заполнить по документу.");
      if(c.legalType==="branch" && !/^\d{9}$/.test(kpp(c)||""))add("branch-kpp",c.restrictedFields?.includes("kpp")?"Ограничение":"Уточнить","КПП",c.restrictedFields?.includes("kpp")?"Недоступен":"Сверьте девять цифр",reason,"Нельзя различить филиалы.","Сверить КПП филиала.");
    }
    if (inn && (!checkInn(inn) || (c.legalType==="individual" && inn.length!==12) || (["branch","domestic"].includes(c.legalType||"")&&inn.length!==10)))
      add(
        "inn",
        "Критично",
        "ИНН",
        inn,
        "Формат или контрольная цифра не совпадают.",
        "Нельзя однозначно определить компанию.",
        "Сверить ИНН с исходной карточкой.",
      );
    if (repeatedInn(c))
      add(
        "duplicate",
        "Уточнить",
        "Повтор ИНН",
        inn,
        "Ещё одна доступная карточка содержит тот же ИНН.",
        "Возможны филиалы и повторы.",
        "Проверить КПП, юрлицо и период.",
      );
    if (!c.restrictedFields?.includes("documents")) documents(c.documents ?? []);
  }
  const procedures=bids.map(b=>b.payload);
  for (const row of bids) {
    const p = row.payload;
    const { add, documents, period } = context(
      "procurement",
      row.id,
      p.name || row.title,
      row.updatedAt,
      [p.applicantName || ""],
      p.responsible,
    );
    for(const text of reviewDeadline(p,procedures,now,p.status)){
      const late=text.startsWith("Истёк");
      add(late?"overdue":"year-gap",late?"Критично":"Уточнить","Срок подачи",p.submissionDeadline,
        deadlineOrigin(p),text,"Открыть срок и сверить с извещением.");
    }
    if(p.invitation?.deadlineRaw && !p.invitation.submissionDeadline)
      add("deadline-source","Уточнить","Срок подачи",p.submissionDeadline||"Не указан",deadlineOrigin(p),"Не удалось распознать дату.","Проверить срок по первоисточнику.");
    period(p.publishedDate, p.submissionDeadline, "Подача заявки");
    period(p.executionStartDate, p.executionEndDate, "Исполнение", "work");
    documents(p.documentVersions ?? []);
    for (const s of [...(p.experience ?? []), ...(p.team ?? [])]) {
      const tool = s.sourceModule === "staff" ? "staff" : "contracts";
      const current = (tool === "staff" ? staff : contracts).find((r) => r.id === s.sourceId);
      const diff=snapshotDifferences(s.snapshot,current?.payload);
      const missing = !known.has(tool + "/" + s.sourceId) || !diff;
      if (missing || diff?.length || !Number.isFinite(Date.parse(s.capturedAt))) {
        const deps=(p.requirements||[]).filter(r=>r.rule?.staffProof ? staffProofChanged(r.rule,s,current?.payload) : r.rule?.proofIds?.includes(s.id) || r.evidenceLinks?.some(e=>e.sourceEntityId===s.sourceId));
        const affected=deps.map(r=>r.rule?.kind==="points"?"баллы":"допуск");
        const changed=!!diff?.length;
        add("snapshot",missing||changed?"Критично":"Уточнить","Снимок источника",s.title || "Связанная карточка",
          missing ? "Карточка недоступна." : changed ? describeDifferences(diff!) : "Дата снимка неизвестна.",
          missing ? "Нельзя подтвердить допуск и право передачи." : changed ?
            "Пересмотреть "+distinct([...affected,"доступ к файлам"]).join(", ")+". Зависимых условий · "+deps.length : "Уточнить дату фиксации.",
          "Сравнить с текущей карточкой до повторной выгрузки.",s.id);
        findings[findings.length - 1].version += JSON.stringify([current?.updatedAt]);
      }
    }
  }
  const rank: Record<Level, number> = { Критично: 0, Уточнить: 1, Ограничение: 2 };
  return findings.sort(
    (a, b) => rank[a.level] - rank[b.level] || b.bids.length - a.bids.length || a.title.localeCompare(b.title, "ru"),
  );
}
