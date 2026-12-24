import type { ProcurementData } from "./types";
import { htmlInvitation, invitationPrice, procurementCurrency } from "./invitationPrice";
export const stages = [
  "Рассмотрение",
  "Запрос разъяснений",
  "Условное согласие",
  "Участие подтверждено",
  "Отказ",
  "Подготовка",
  "Подана",
] as const;
export type Invitation = Partial<
  Pick<
    ProcurementData,
    | "customer"
    | "subject"
    | "organizer"
    | "platform"
    | "sourceUrl"
    | "lot"
    | "procedureId"
    | "submissionDeadline"
    | "submissionTime"
    | "timeZone"
    | "nmc"
    | "questionDeadline"
    | "responsible"
  >
> & {
  messageId: string;
  sender: string;
  sentAt: string;
  kind: "Входящее" | "Черновик" | "Отправленное" | "Пересылка" | "Таблица";
  stage: (typeof stages)[number];
  currency?: string;
  priceRaw?: string;
  priceMinor?: number;
  priceIssue?: string;
  nmcNotRequired?: boolean;
  deadlineRaw?: string;
  vat?: string;
  documents?: string;
  quote?: string;
  attachments?: string[];
  table?: Record<string, string>;
  evidence?: string;
};
const norm = (s: string) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/\s+/g, " ")
    .trim();
export function procedureKey(
  p: Pick<Invitation, "procedureId" | "platform" | "lot" | "sourceUrl">,
) {
  let domain = "",
    id = p.procedureId?.trim();
  try {
    const u = new URL(p.sourceUrl ?? "");
    if (["https:", "http:"].includes(u.protocol)) {
      domain = u.hostname.replace(/^www\./, "");
      id ||=
        u.searchParams.get("regNumber") ||
        u.searchParams.get("id") ||
        u.pathname.match(/\/([\w-]*\d[\w-]*)\/?$/)?.[1];
    }
  } catch {
    /* No URL is a valid reason to require manual matching. */
  }
  const platform = norm(domain || p.platform || "");
  return id && platform
    ? JSON.stringify([platform, id.trim(), String(p.lot ?? "").trim()])
    : "";
}
function decode(s: string, encoding: string, charset = "utf-8") {
  try {
    if (/base64|^b$/i.test(encoding))
      return new TextDecoder(charset).decode(
        Uint8Array.from(atob(s.replace(/\s/g, "")), (c) => c.charCodeAt(0)),
      );
    if (/quoted-printable|^q$/i.test(encoding)) {
      const raw = (/^q$/i.test(encoding) ? s.replace(/_/g, " ") : s)
        .replace(/=\n/g, "")
        .replace(/=([\da-f]{2})/gi, (_, h) =>
          String.fromCharCode(parseInt(h, 16)),
        );
      return new TextDecoder(charset).decode(
        Uint8Array.from(raw, (c) => c.charCodeAt(0)),
      );
    }
    return s;
  } catch {
    throw new Error(
      "Не удалось прочитать кодировку письма. Выберите текстовую копию.",
    );
  }
}
export function localDate(raw: string) {
  const ru = raw.match(/(\d\d?)\.(\d\d?)\.(\d{4})/);
  const excel = /^\d{5}(?:\.\d+)?$/.test(raw)
    ? new Date((+raw - 25569) * 86400000).toISOString().slice(0, 10)
    : "";
  const date = ru
    ? [ru[3], ru[2].padStart(2, "0"), ru[1].padStart(2, "0")].join("-")
    : raw.match(/\d{4}-\d\d-\d\d/)?.[0] || excel;
  return date &&
    !isNaN(Date.parse(date)) &&
    new Date(date).toISOString().slice(0, 10) === date
    ? date
    : "";
}
function deadline(s: string) {
  const fraction = /^\d{5}\.\d+$/.test(s)
    ? new Date(Math.round((+s - 25569) * 1440) * 60000)
        .toISOString()
        .slice(11, 16)
    : "";
  return {
    deadlineRaw: s,
    submissionDeadline: localDate(s),
    submissionTime:
      s.match(/(?:^|\s)((?:[01]?\d|2[0-3]):[0-5]\d)/)?.[1]?.padStart(5, "0") ||
      fraction,
    timeZone:
      s.match(/МСК|UTC[+-]\d{1,2}(?::\d\d)?|GMT[+-]\d{1,2}/iu)?.[0] || "",
  };
}
export type MailPart = { name: string; encoded?: string };
export function readMail(
  raw: string,
  kind: Invitation["kind"] = "Входящее",
  files?: MailPart[],
): Invitation[] {
  const text = raw.replace(/\r/g, "");
  const parts = text.split("\n\n");
  const hasHeader =
    /^(?:Subject|From|Message-ID|Date|Content-Type|X-Unsent):/im.test(parts[0]);
  const head = hasHeader ? parts.shift()!.replace(/\n[\t ]+/g, " ") : "";
  const header = (name: string) =>
    (
      head.match(new RegExp("^" + name + ":\\s*(.*)$", "im"))?.[1] ?? ""
    ).replace(/=\?([^?]+)\?([BQ])\?([^?]+)\?=/gi, (_, c, e, v) =>
      decode(v, e, c),
    );
  if (header("X-Unsent") === "1") kind = "Черновик";
  const attachments: string[] = [];
  function plain(h: string, b: string, depth = 0): string {
    if (depth > 4) return "";
    const boundary = h.match(/boundary="?([^";\s]+)/i)?.[1];
    if (boundary) {
      const pieces = b
        .split("--" + boundary)
        .slice(1, 151)
        .map((block) => {
          const [sub, ...rest] = block.trimStart().split("\n\n");
          return plain(sub, rest.join("\n\n"), depth + 1);
        })
        .filter(t=>t.trim());
      return /multipart\/alternative/i.test(h) ? pieces[0] || "" : pieces.join("\n");
    }
    const file = h.match(/(?:filename|\bname)\s*=\s*"?([^";\n]+)/i)?.[1];
    if (file || /Content-Disposition:\s*attachment/i.test(h)) {
      const name =
        (file ?? "Вложение")
          .replace(/=\?([^?]+)\?([BQ])\?([^?]+)\?=/gi, (_, c, e, v) =>
            decode(v, e, c),
          )
          .split(/[\\/]/)
          .pop() || "Вложение";
      attachments.push(name);
      files?.push({
        name,
        encoded: /Content-Transfer-Encoding:\s*base64/i.test(h)
          ? b.replace(/\s+/g, "")
          : undefined,
      });
      return "";
    }
    if (
      /Content-Type:\s*(?!text\/)/i.test(h.replace(/:\s+/g, ":")) &&
      !/Content-Type:\s*text\//i.test(h)
    )
      return "";
    const val = decode(
      b,
      h.match(/Content-Transfer-Encoding:\s*(\S+)/i)?.[1] ?? "",
      h.match(/charset="?([^";\s]+)/i)?.[1],
    );
    return /text\/html/i.test(h) || (!h && /<(?:html|p|div|table)(?:\s|>)/i.test(val))
      ? htmlInvitation(val) : val;
  }
  const body = plain(head, parts.join("\n\n")).replace(/^[ \t]+/gm,"")
    .replace(/^(НМЦК?|Начальная цена|Цена|Предмет|Срок подачи):[ \t]*\n(?!(?:[^:\n]{1,36}):)/gimu,"$1: ");
  const [present, ...quoted] = body.split(
    /^(?:>|-{2,}.*(?:Original|Forwarded|Исходное|Пересылаемое)|От:\s|From:\s)/im,
  );
  const chunks = present
    .split(/(?=^(?:Закупка|Процедура)\s*(?:№|:))/imu)
    .filter((s) => s.trim());
  const items =
    chunks.length > 1 &&
    /^(закупка|процедура)/iu.test(chunks[1]) &&
    !/^(закупка|процедура)/iu.test(chunks[0])
      ? chunks.slice(1)
      : chunks;
  return (items.length ? items : [""]).map((part) => {
    const f = (labels: string) =>
      part
        .match(
          new RegExp(
            "^(?:" + labels + ")[ \\t]*(?:№|:|—)[ \\t]*([^\\n]+)",
            "imu",
          ),
        )?.[1]
        ?.trim() || "";
    const subject = f("Предмет|Наименование") || header("Subject");
    const price = f("НМЦК?|Начальная цена|Цена");
    const parsedPrice = invitationPrice(price, f("Валюта"));
    const stage =
      kind === "Черновик"
        ? "Рассмотрение"
        : /если|при условии/iu.test(part)
          ? "Условное согласие"
          : /разъясн|уточни/iu.test(part)
            ? "Запрос разъяснений"
            : "Рассмотрение";
    return {
      messageId: header("Message-ID"),
      sender: header("From"),
      sentAt: header("Date"),
      kind: quoted.length && kind === "Входящее" ? "Пересылка" : kind,
      stage,
      evidence: part.trim().slice(0, 8000),
      quote: quoted.join("\n").slice(0, 2000),
      attachments,
      subject,
      customer: f("Клиент|Заказчик"),
      organizer: f("Организатор"),
      procedureId: f("Процедура|Номер процедуры|Закупка"),
      lot: f("Лот"),
      platform: f("Площадка|ЭТП"),
      sourceUrl: part.match(/https?:\/\/[^\s<>"]+/)?.[0].replace(/[.,)]$/, ""),
      ...deadline(f("Срок подачи|Подача до|Подать до")),
      questionDeadline: localDate(f("Срок разъяснений|Вопросы до")),
      responsible: f("Ответственный"),
      documents: f("Документы|Состав заявки"),
      ...parsedPrice,
      vat: f("НДС") || price.match(/\d+\s*%/)?.[0],
    };
  });
}
export function monitorRows(rows: string[][], sheet: string): Invitation[] {
  if (!["тендера в работе", "csv"].includes(norm(sheet)))
    throw new Error(
      "Вычисляемый лист не используется. Выберите «Тендера в работе».",
    );
  const i = rows.findIndex(
    (row) =>
      row.map(norm).includes("предмет") &&
      row.map(norm).some((h) => ["клиент", "заказчик"].includes(h)),
  );
  if (i < 0) throw new Error("Нет заголовков «Клиент» и «Предмет».");
  const header = rows[i].map(norm),
    found: Invitation[] = [];
  for (const [offset, row] of rows.slice(i + 1).entries()) {
    const table = Object.fromEntries(
      header.map((h, col) => [h, String(row[col] ?? "").trim()]),
    );
    const customer = table.клиент || table.заказчик;
    if (!customer && !table.предмет) {
      if (found.length) break;
      continue;
    }
    if (norm(table.предмет) === "предмет" || !customer || !table.предмет) break;

    found.push({
      table,
      messageId: sheet + " · " + (i + 2 + offset),
      sender: "",
      sentAt: "",
      kind: "Таблица",
      stage: "Рассмотрение",
      customer,
      subject: table.предмет,
      lot: table.лот,
      procedureId: table["номер процедуры"] || table.процедура,
      sourceUrl: table.ссылка,
      platform: table.площадка,
      ...deadline(table["срок подачи"] || ""),
      ...invitationPrice(table.нмц || table.нмцк || "",table.валюта),
      responsible: table.ответственный,
    });
  }
  return found;
}
export function mergeInvitation(item: ProcurementData, source: Invitation) {
  const next = { ...item };
  const keys = [
    "customer",
    "subject",
    "organizer",
    "procedureId",
    "sourceUrl",
    "lot",
    "platform",
    "submissionDeadline",
    "submissionTime",
    "questionDeadline",
    "timeZone",
    "responsible",
  ] as const;
  const conflicts: string[] = [];
  for (const key of keys) {
    const value = source[key];
    if (!value || String(value).startsWith("=")) continue;
    if (!next[key]) Object.assign(next, { [key]: value });
    else if (next[key] !== value) conflicts.push(key);
  }
  if(source.nmc && !source.priceIssue && source.currency){
    if(item.nmc || item.nmcNotRequired || (item.nmcCurrency && item.nmcCurrency!==source.currency)) {
      if(item.nmc!==source.nmc || procurementCurrency(item)!==source.currency)conflicts.push("nmc");
    } else {
      next.nmc=source.nmc;
      next.nmcCurrency=source.currency;
    }
  } else if(source.nmcNotRequired && !item.nmc) next.nmcNotRequired=true;
  else if(source.priceIssue || source.nmcNotRequired && item.nmc) conflicts.push("nmc");
  if (item.nmc && item.nmcCurrency === undefined) next.nmcCurrency=procurementCurrency(item);
  const previous = item.correspondence ?? [];
  if (!previous.some((s) => JSON.stringify(s) === JSON.stringify(source)))
    next.correspondence = [...previous, source];
  next.invitation = source;
  next.name ||= next.subject;
  return { next, conflicts };
}
// Used by the isolated monitor and any future authenticated adapter. No source writes.
export function reconcileSheet(
  current: Record<string, string>,
  readBefore: Record<string, string>,
  incoming: Record<string, string>,
) {
  const proposed = { ...current },
    conflicts: string[] = [];
  for (const [key, value] of Object.entries(incoming)) {
    if (!value || value.startsWith("=") || current[key]?.startsWith("="))
      continue;
    if (current[key] !== readBefore[key]) {
      conflicts.push(key);
      continue;
    }
    if (current[key] && current[key] !== value) {
      conflicts.push(key);
      continue;
    }
    proposed[key] = value;
  }
  return { proposed, conflicts };
}
