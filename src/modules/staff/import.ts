import { parseCsv } from "../../lib/csv";
import { cooperationBases, emptyOrganizationalAssignment, emptyStaff, emptyStaffDocument, workStatuses, type StaffData } from "./types";

export type StaffImportField = "fullName" | "birthDate" | "role" | "grade" | "primarySpecialization" | "additionalSpecializations" | "competencies" | "industries" | "skills" | "qualification" | "basis" | "basisOther" | "basisNumber" | "legalEntity" | "department" | "startDate" | "endDate" | "status" | "phone" | "email" | "contacts" | "experienceYears" | "experienceText" | "certificates" | "certificateStatuses" | "education" | "location" | "travelReadiness" | "availableFrom" | "availableTo" | "hourlyRate" | "disclosureAllowed" | "notes";
export type StaffImportMapping = Record<StaffImportField, number>;

export interface StaffImportDefaults { legalEntity: string; department: string; basis: StaffData["basis"]; status: StaffData["status"] }

export const staffImportFields: Array<[StaffImportField, string, string[]]> = [
  ["fullName", "ФИО *", ["фио", "сотрудник", "имя"]], ["birthDate", "Дата рождения", ["дата рождения", "рождение"]],
  ["role", "Должность / роль *", ["должность", "роль", "должность / роль"]], ["grade", "Грейд", ["грейд", "уровень"]],
  ["primarySpecialization", "Основная специализация", ["основная специализация"]], ["additionalSpecializations", "Дополнительные специализации", ["дополнительные специализации"]],
  ["competencies", "Ключевые компетенции", ["ключевые компетенции", "компетенции"]], ["industries", "Отраслевой опыт", ["отраслевой опыт", "отрасли"]],
  ["skills", "Навыки", ["навыки"]], ["qualification", "Квалификация", ["квалификация", "специализация"]],
  ["basis", "Основание", ["основание", "тип сотрудничества"]], ["basisOther", "Пояснение основания", ["пояснение основания", "иное основание"]],
  ["basisNumber", "Реквизиты основания", ["реквизиты основания", "номер основания", "договор"]], ["legalEntity", "Юрлицо", ["юрлицо", "юридическое лицо", "организация работодателя"]],
  ["department", "Отдел", ["отдел", "подразделение", "департамент"]], ["startDate", "Начало", ["начало", "дата начала"]], ["endDate", "Окончание", ["окончание", "дата окончания"]],
  ["status", "Статус", ["статус", "рабочий статус"]], ["phone", "Телефон", ["телефон", "phone"]], ["email", "Email", ["email", "электронная почта", "почта"]],
  ["contacts", "Контакты", ["контакты"]], ["experienceYears", "Стаж, лет", ["стаж* (вспом.), лет", "стаж (вспом.), лет", "стаж*", "стаж"]], ["experienceText", "Описание стажа", ["стаж, лет", "описание стажа", "текстовый стаж"]],
  ["certificates", "Сертификаты", ["сертификаты"]], ["certificateStatuses", "Сроки сертификатов", ["срок действия сертификатов", "сроки сертификатов"]],
  ["education", "Образование", ["образование"]], ["location", "Город / страна", ["город / страна", "город", "локация"]], ["travelReadiness", "Командировки", ["готовность к командировкам", "командировки"]],
  ["availableFrom", "Доступен с", ["доступен с", "занятость с"]], ["availableTo", "Доступен до", ["доступен до", "занятость до"]],
  ["hourlyRate", "Ставка", ["ставка", "часовая ставка"]], ["disclosureAllowed", "Можно включать в заявку", ["можно включать в заявку", "раскрытие разрешено"]],
  ["notes", "Примечания", ["примечания", "комментарий", "примечание / требует проверки"]],
];

const normalized = (value: string) => value.toLowerCase().trim().replace(/\s+/g, " ");
const lines = (value: string) => value.split(/\r?\n|;/).map((entry) => entry.trim()).filter((entry) => entry && !/^не указано$/i.test(entry));
// Keep the familiar display for ordinary lists. A comma inside a name needs
// a distinct separator. Quote complex and single ambiguous names as CSV fields.
export function formatStaffList(entries: readonly string[] = []) {
  const commas = entries.some(entry => entry.includes(","));
  if ((entries.length === 1 && commas) || entries.some(entry => /[;"\r\n]|^\s*[=+@-]|^не указано$/iu.test(entry))) {
    return entries.map(entry => '"' + entry.replace(/"/g, '""') + '"').join(", ");
  }
  return entries.join(commas ? "; " : ", ");
}

function registryList(value: string) {
  if (/^"(?:[^"]|"")*"(?:,\s*"(?:[^"]|"")*")*$/u.test(value)) {
    // Explicit header fixes the delimiter even when a quoted item contains semicolons.
    return parseCsv("a,b\n" + value).slice(1).flat().filter(Boolean);
  }
  return lines(/[;\r\n]/.test(value) ? value : value.replace(/,\s+/g, ";"));
}

// This is also the allowed range for an experience value in the document workbench.
export const maxStaffExperienceYears = 100;
export const validStaffExperience = (years: number) => Number.isFinite(years) && years >= 0 && years <= maxStaffExperienceYears;
function yearsFrom(value: string) {
  // A date, date range or certificate code is not a number of years.
  const years = value.match(/^(\d{1,3}(?:[.,]\d+)?)$/)
    ?? value.match(/(?:^|\s)(\d{1,3}(?:[.,]\d+)?)\+?\s*(?:лет|год(?:а|ов)?)(?!\p{L})/iu);
  const result = years ? Number(years[1].replace(",", ".")) : NaN;
  return validStaffExperience(result) ? result : undefined;
}
const certificateValidity = (status: string) => {
  if (/бессроч/u.test(status.toLowerCase())) return { unlimited: true, expiresDate: "" };
  const iso = status.match(/\b(20\d{2})-(\d{2})-(\d{2})\b/);
  if (iso) return { unlimited: false, expiresDate: iso[0] };
  const russian = status.match(/\b(\d{2})\.(\d{2})\.(20\d{2})\b/);
  if (russian) return { unlimited: false, expiresDate: `${russian[3]}-${russian[2]}-${russian[1]}` };
  const year = status.match(/\b(20\d{2})\b/);
  return { unlimited: false, expiresDate: year ? `${year[1]}-12-31` : "" };
};

export function detectStaffMapping(headers: string[]): StaffImportMapping {
  const names = headers.map(normalized);
  // Match whole captions. Prefer a specific alias (e.g. the legacy helper
  // column for years) over a generic one regardless of spreadsheet order.
  return Object.fromEntries(staffImportFields.map(([key, , aliases]) => [
    key, aliases.map(alias => names.indexOf(normalized(alias))).find(index => index >= 0) ?? -1,
  ])) as StaffImportMapping;
}

export function mapStaffRows(rows: string[][], mapping: StaffImportMapping, defaults: StaffImportDefaults = { legalEntity: "", department: "", basis: "Трудовой договор", status: "Не указано" }): { items: StaffData[]; issues: string[] } {
  const issues: string[] = [];
  const value = (row: string[], key: StaffImportField) => mapping[key] >= 0 ? (row[mapping[key]] || "").trim() : "";
  const items = rows.filter((row) => row.some((cell) => cell.trim())).map((row, rowIndex) => {
    const rawBasis = value(row, "basis") || defaults.basis;
    const rawStatus = value(row, "status") || defaults.status;
    if (rawBasis && !cooperationBases.includes(rawBasis as never)) issues.push(`Строка ${rowIndex + 2}: неизвестное основание «${rawBasis}»`);
    if (rawStatus && !workStatuses.includes(rawStatus as never)) issues.push(`Строка ${rowIndex + 2}: неизвестный статус «${rawStatus}»`);
    const contacts = value(row, "contacts");
    const email = value(row, "email") || contacts.match(/[\w.+-]+@[\w.-]+\.[A-Za-zА-Яа-я]{2,}/)?.[0] || "";
    // CSV escapes a leading plus for spreadsheet safety. Undo only the numeric phone case.
    const phone = value(row, "phone").replace(/^'(?=\+\d[\d ()-]*$)/, "") || contacts.match(/(?:\+7|8)[\d ()-]{9,}/)?.[0]?.trim() || "";
    const primarySpecialization = value(row, "primarySpecialization") || value(row, "qualification");
    const additionalSpecializations = lines(value(row, "additionalSpecializations"));
    const competencies = registryList(value(row, "competencies"));
    const industries = registryList(value(row, "industries"));
    const skillValues = [...lines(value(row, "skills")), ...additionalSpecializations, ...competencies];
    const numericExperience = value(row, "experienceYears");
    const experienceNotes = value(row, "experienceText");
    const years = yearsFrom(numericExperience || experienceNotes);
    if (numericExperience && years === undefined) {
      issues.push("Строка " + (rowIndex + 2) + ": проверьте стаж. Укажите от 0 до " + maxStaffExperienceYears + " лет или оставьте поле пустым.");
    }
    const certificateNames = lines(value(row, "certificates"));
    // Statuses are positional. Removing an empty/unknown item would shift the
    // next certificate's expiry onto the previous certificate.
    const certificateStatuses = value(row, "certificateStatuses").split(/\r?\n|;/).map((entry) => entry.trim());
    const documents = certificateNames.map((name, index) => { const status = certificateStatuses[index]; const comment = status && !/^не указано$/i.test(status) ? status : "Срок действия не указан"; return { ...emptyStaffDocument("certificate"), type: "Сертификат", name, comment, ...certificateValidity(comment) }; });
    const education = value(row, "education");
    if (education && !/^не указано$/i.test(education)) documents.push({ ...emptyStaffDocument("education"), type: "Образование", name: education });
    const basis = cooperationBases.includes(rawBasis as never) ? rawBasis as StaffData["basis"] : "Иное";
    const status = workStatuses.includes(rawStatus as never) ? rawStatus as StaffData["status"] : "Не указано";
    const role = value(row, "role");
    const assignment = { ...emptyOrganizationalAssignment(), legalEntity: value(row, "legalEntity") || defaults.legalEntity, department: value(row, "department") || defaults.department, position: role, engagementType: basis, engagementOther: value(row, "basisOther"), status, basisNumber: value(row, "basisNumber"), startDate: value(row, "startDate"), endDate: value(row, "endDate") };
    return {
      ...emptyStaff(), fullName: value(row, "fullName"), birthDate: value(row, "birthDate"), role, grade: value(row, "grade"),
      skills: [...new Set(skillValues)], qualification: primarySpecialization, primarySpecialization, additionalSpecializations, competencies, industries,
      location: value(row, "location"), travelReadiness: value(row, "travelReadiness"), organizationalAssignments: [assignment],
      basis, basisOther: value(row, "basisOther"), basisNumber: value(row, "basisNumber"), startDate: value(row, "startDate"), endDate: value(row, "endDate"), status,
      phone, email, experienceYears: years ?? 0, experienceNotes,
      ...(years === 0 && numericExperience ? { experienceConfirmedZero: true } : {}),
      availableFrom: value(row, "availableFrom"), availableTo: value(row, "availableTo"),
      hourlyRate: Number(value(row, "hourlyRate").replace(",", ".")) || 0, disclosureAllowed: /^(да|yes|true|1)$/i.test(value(row, "disclosureAllowed")), documents,
      notes: [value(row, "notes"), contacts && !email && !phone ? `Исходные контакты: ${contacts}` : ""].filter(Boolean).join("\n"),
    };
  });
  return { items, issues };
}
