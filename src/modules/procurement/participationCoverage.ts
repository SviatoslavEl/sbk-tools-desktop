import type { ContractData } from "../contracts/types";
import { documentIsValid } from "../staff/selection";
import { currentStaffDocuments, staffAssignments, type StaffData } from "../staff/types";
import type { ProcurementData, ProcurementRequirement } from "./types";

export const participationRoutes = [
  { id: "self", label: "Самостоятельно" },
  { id: "partner", label: "Через партнёра" },
  { id: "subcontract", label: "С субподрядом" },
] as const;
export type CoverageRoute = typeof participationRoutes[number]["id"];
type ExternalRoute = Exclude<CoverageRoute, "self">;
type RequirementScope = "applicant" | "other-eligible" | "unknown";
export type CoverageStatus = "covered" | "blocked" | "review" | "na";
export interface CoverageRule {
  status: "allowed" | "denied" | "unknown";
  versionId?: string;
  fragmentId?: string;
  quote?: string;
}
export interface CoverageAssignment {
  holder: "own" | "partner";
  sourceId: string;
  partnerId?: string;
  expiresOn?: string;
  requirementText: string;
  holderEntity: string;
}
export interface ParticipationCoverage {
  ownEntity: string;
  routes: Partial<Record<ExternalRoute, { partnerId: string; rule: CoverageRule }>>;
  scopes: Record<string, { scope: RequirementScope; text: string }>;
  assignments: Partial<Record<CoverageRoute, Record<string, CoverageAssignment>>>;
}
interface Evidence {
  id: string;
  kind: "document" | "staff" | "experience";
  title: string;
  detail: string;
  entity?: string;
  staff?: Partial<StaffData>;
  keywords?: string;
  problem?: string;
}

export const emptyParticipationCoverage = (): ParticipationCoverage => ({
  ownEntity: "", routes: {}, scopes: {}, assignments: {},
});
export const emptyCoverageRule: CoverageRule = { status: "unknown" };

export function newestProcurementDocuments(item: ProcurementData) {
  return [...new Map(item.documentVersions.map((entry) => [entry.documentId, entry])).values()];
}

function entityKey(name: string) {
  return name.normalize("NFKC").toLocaleLowerCase("ru-RU").replace(/ё/gu, "е")
    .replace(/общество с ограниченной ответственностью/gu, "ооо").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function sameEntity(left = "", right = "") { return !!left.trim() && !!right.trim() && entityKey(left) === entityKey(right); }

const employment = /(?:в\s+штате|(?<!\p{L})штатн\p{L}*|трудов\p{L}*\s+договор)/iu;
function requirementScope(requirement: ProcurementRequirement, settings: ParticipationCoverage): RequirementScope {
  const manual = settings.scopes[requirement.id];
  const text = requirement.text;
  const alternatives = /(?:в\s+том\s+числе|либо|или\s+с|не\s+обязательно|допускается\s+привлеч)/iu.test(text);
  if (!alternatives && /(?:в\s+штате\s+(?:самого\s+)?(?:участника|заявителя)|(?:выдан\p{L}*|оформлен\p{L}*)\s+(?:на\s+имя\s+)?(?:участника|заявителя)|(?:лицензи\p{L}*|опыт)\s+(?:самого\s+)?(?:участника|заявителя))/iu.test(text)) return "applicant";
  return manual?.text === text ? manual.scope : "unknown";
}

export function availableParticipationEvidence(item: ProcurementData, validOn: string): Evidence[] {
  const current = new Set(newestProcurementDocuments(item).map(({ versionId }) => versionId));
  const documents = item.documentVersions.map((file): Evidence => ({
    id: `document:${file.versionId}`, kind: "document", title: file.fileName,
    detail: file.source, keywords: file.extractedText.slice(0, 2_000), problem: !file.relativePath ? "У версии отсутствует сохранённый файл." : !current.has(file.versionId)
      ? "У документа появилась новая редакция. Выберите актуальную версию." : undefined,
  }));
  const experience = item.experience.map((entry): Evidence => {
    const contract = entry.snapshot as Partial<ContractData>;
    return { id: `experience:${entry.id}`, kind: "experience", title: entry.title || "Договор из опыта",
      detail: [contract.number, contract.date, contract.performingLegalEntity].filter(Boolean).join(" · "),
      keywords: [contract.subject, contract.workScope, contract.industry, ...(contract.standards ?? [])].filter(Boolean).join(" "),
      entity: contract.performingLegalEntity, problem: contract.disclosureAllowed !== true
        ? "Договор помечен как конфиденциальный. Приложите разрешённое подтверждение." : !contract.documents?.some((doc) => doc.relativePath)
          ? "В снимке договора отсутствуют файлы подтверждения." : undefined };
  });
  const staff = item.team.flatMap((entry): Evidence[] => {
    const person = entry.snapshot as Partial<StaffData>;
    if (person.disclosureAllowed !== true) return [];
    return currentStaffDocuments(person.documents).filter((doc) => doc.name || doc.type || doc.fileName).map((doc) => {
      const problem = !doc.relativePath ? "Подтверждающий файл отсутствует в снимке сотрудника."
        : doc.issuedDate && doc.issuedDate > validOn ? "Документ выдан позже проверяемой даты."
        : ["certificate", "permit"].includes(doc.category) && !documentIsValid(doc, validOn) ? "Срок действия не подтверждён на проверяемую дату."
        : doc.expiresDate && doc.expiresDate < validOn && !doc.unlimited ? "Срок действия истёк."
        : undefined;
      return { id: `staff:${entry.id}:${doc.id}`, kind: "staff", title: `${entry.title || person.fullName || "Сотрудник"} · ${doc.name || doc.type || doc.fileName}`,
        detail: [doc.fileName, doc.expiresDate ? `до ${doc.expiresDate}` : doc.unlimited ? "бессрочно" : ""].filter(Boolean).join(" · "),
        staff: person, keywords: [doc.type, doc.issuer, doc.seriesNumber].join(" "), problem };
    });
  });
  return [...documents, ...experience, ...staff];
}

export function assessParticipation(item: ProcurementData, settings: ParticipationCoverage, route: CoverageRoute, today: string) {
  const config = route === "self" ? undefined : settings.routes[route];
  const thirdParty = item.partners.find(({ id }) => id === config?.partnerId);
  const applicant = route === "partner" ? thirdParty?.name ?? "" : settings.ownEntity;
  const date = item.submissionDeadline > today ? item.submissionDeadline : today;
  const validOn = item.executionEndDate > date ? item.executionEndDate : date;
  const sources = availableParticipationEvidence(item, validOn);
  const byId = new Map(sources.map((source) => [source.id, source]));
  const permission = config?.rule;
  const version = newestProcurementDocuments(item).find(({ versionId }) => versionId === permission?.versionId);
  const fragment = version?.fragments.find(({ id }) => id === permission?.fragmentId);
  const permissionVerified = !!permission?.quote?.trim() && !!fragment?.text.includes(permission.quote);
  let routeStatus: CoverageStatus = "covered";
  let explanation = "";
  if (route !== "self" && permission?.status === "denied" && permissionVerified) {
    routeStatus = "blocked"; explanation = "В документации зафиксирован запрет на эту схему.";
  } else if (route !== "self" && (permission?.status !== "allowed" || !permissionVerified)) {
    routeStatus = "review"; explanation = "Нужен актуальный пункт документации, разрешающий эту схему.";
  } else if (!applicant.trim() || (route === "subcontract" && !thirdParty?.name.trim())) {
    routeStatus = "review"; explanation = "Укажите юридические лица участников схемы.";
  } else if (route === "subcontract" && sameEntity(applicant, thirdParty?.name)) {
    routeStatus = "blocked"; explanation = "Участник и субподрядчик должны быть разными компаниями.";
  }

  const rows = item.requirements.map((requirement) => {
    const scope = requirementScope(requirement, settings);
    const assignment = settings.assignments[route]?.[requirement.id];
    const evidence = assignment ? byId.get(assignment.sourceId) : undefined;
    const external = assignment?.holder === "partner";
    const holder = external ? thirdParty?.name ?? "" : settings.ownEntity;
    const holderCurrent = !external || !!thirdParty && assignment.partnerId === thirdParty.id;
    const holderIsApplicant = route === "partner" ? external && holderCurrent : !external;
    const inStaff = employment.test(requirement.text);
    const result = (status: CoverageStatus, reason: string) => ({ requirement, scope, assignment, evidence, holder, status, reason });
    if (requirement.status === "Неприменимо") return result("na", "В матрице отмечено как неприменимое.");
    if (!requirement.text.trim()) return result("review", "Уточните формулировку требования.");
    if (!assignment) return result("review", "Выберите, кто закрывает требование, и укажите подтверждение.");
    if (assignment.requirementText !== requirement.text) return result("review", "Формулировка требования изменилась. Выберите подтверждение заново.");
    if (!holder.trim() || !holderCurrent || !sameEntity(assignment.holderEntity, holder)) return result("review", "Проверьте юридическое лицо владельца подтверждения.");
    if (!holderIsApplicant) {
      if (route === "self" || scope === "applicant") return result("blocked", "Требование должен закрыть участник своими документами.");
      if (scope === "unknown") return result("review", "Уточните у заказчика, принимает ли он это подтверждение от другого лица.");
    }
    if (!evidence) return result("review", "Выберите доступный подтверждающий документ.");
    if (evidence.problem) return result("review", evidence.problem);
    if (evidence.entity && !sameEntity(evidence.entity, holder)) return result("blocked", "Опыт относится к другому юридическому лицу.");
    if (evidence.kind === "experience" && !evidence.entity) return result("review", "В снимке опыта не указано юрлицо исполнителя.");
    if (assignment.expiresOn && assignment.expiresOn < validOn) return result("blocked", `Действие подтверждения заканчивается до ${validOn}.`);
    if (evidence.staff) {
      const person = evidence.staff as StaffData;
      const availableFrom = item.executionStartDate || date;
      if ((person.availableFrom && person.availableFrom > availableFrom) || (person.availableTo && person.availableTo < validOn)) {
        return result("blocked", "Период доступности сотрудника не покрывает нужные даты.");
      }
      const active = staffAssignments(person).filter((entry) => sameEntity(entry.legalEntity, holder)
        && entry.status === "Работает" && (!entry.startDate || entry.startDate <= date) && (!entry.endDate || entry.endDate >= validOn));
      const inCompany = inStaff ? active.some((entry) => ["Трудовой договор", "Штат", "Внутреннее совместительство"].includes(entry.engagementType)) : active.length > 0;
      if (!inCompany) return result("blocked", inStaff ? "Не подтверждена работа в штате указанного участника." : "Не подтверждена действующая связь сотрудника с указанным юрлицом.");
    } else if (inStaff && evidence.kind !== "document") {
      return result("review", "Для работы в штате приложите подтверждение трудовых отношений.");
    }
    return result("covered", "Назначено подтверждение для этого варианта.");
  });
  const blockers = rows.filter(({ requirement, status }) => requirement.mandatory && !["na", "covered"].includes(status));
  const ready = routeStatus === "covered" && rows.some(({ requirement, status }) => requirement.mandatory && status !== "na") && blockers.length === 0;
  return { rows, blockers, ready, routeStatus, explanation, applicant, thirdParty, sources, date, validOn };
}

const proofStopWords = /^(?:действ|лиценз|сертиф|подтве|работ|услуг|компан|участн|налич|необхо|долж|штат|провед|докуме)/u;
export function suggestedParticipationEvidence(requirement: ProcurementRequirement, sources: Evidence[]) {
  const words = [...new Set((requirement.text.toLocaleLowerCase("ru-RU").match(/[\p{L}\p{N}]{3,}/gu) ?? [])
    .filter((word) => !proofStopWords.test(word)))];
  const strong = new Set((requirement.text.match(/(?<![A-Za-z])(?:[A-Z][A-Z0-9-]{2,}|[0-9][A-Z0-9-]{3,})(?![A-Za-z])/gu) ?? []).map((word) => word.toLowerCase()));
  return sources.filter(({ problem }) => !problem).map((source) => {
    const content = `${source.title} ${source.keywords ?? ""}`.toLocaleLowerCase("ru-RU");
    const matched = words.filter((word) => content.includes(word));
    const score = matched.filter((word) => strong.has(word)).length * 4 + matched.length;
    return { source, score };
  }).filter(({ score }) => score >= 2).sort((a, b) => b.score - a.score).slice(0, 5).map(({ source }) => source);
}
