import type { ProcurementData } from "./types";

/** Prices are parsed as complete decimal strings. A single three-digit tail
 * is ambiguous without an explicit locale. Never guess a conversion rate. */
export function priceMinor(input: string): number | undefined {
  const value = input.trim().replace(/[\u00a0\u202f]/g, " ");
  if (
    !/^(?:\d+|\d{1,3}(?: \d{3})+)(?:[.,]\d{1,2})?$/.test(value) &&
    !/^\d{1,3}(?:\.\d{3})+(?:,\d{1,2})$/.test(value) &&
    !/^\d{1,3}(?:,\d{3})+(?:\.\d{1,2})$/.test(value) &&
    !/^\d{1,3}([.,])\d{3}(?:\1\d{3})+$/.test(value)
  )
    return;
  const fraction = /[.,](\d{1,2})$/.exec(value);
  const digits = (fraction ? value.slice(0, fraction.index) : value).replace(
    /[., ]/g,
    "",
  );
  const result =
    Number(digits) * 100 + Number((fraction?.[1] ?? "").padEnd(2, "0"));
  if (Number.isSafeInteger(result) && result > 0 && result < 1e15)
    return result;
}

const code = (v: string) => {
  const t = v.trim().toUpperCase();
  if (/^(?:₽|РУБ(?:ЛЕЙ|ЛЯ|ЛЬ)?\.?|RUR|RUB)$/.test(t)) return "RUB";
  if (t === "€") return "EUR";
  return /^[A-Z]{3}$/.test(t) ? t : "";
};
export function invitationPrice(raw: string, field = "") {
  const priceRaw = raw.trim();
  if (!priceRaw) return { priceRaw, currency: code(field) };
  if (
    /^(?:(?:цена|нмцк?)\s+)?(?:заказчик(?:ом)?\s+)?не\s+установ(?:ил|лена|лено)\.?$/iu.test(
      priceRaw,
    )
  )
    return { priceRaw, nmcNotRequired: true };
  const match =
    /^(\d[\d., \u00a0\u202f]*?)\s*(₽|€|руб(?:лей|ля|ль)?\.?|[a-z]{3})?(?:[\s,]+(?:в том числе |в т\.?\s*ч\.? |с |без )?НДС(?:\s+\d{1,2}\s*%)?)?$/iu.exec(
      priceRaw,
    );
  const minor = match && priceMinor(match[1]);
  const inline = code(match?.[2] ?? ""),
    extra = code(field);
  const currency = inline || extra;
  if (!minor || (field && !extra) || (extra && inline && extra !== inline))
    return {
      priceRaw,
      priceIssue: "Неоднозначная сумма или валюта. Сверьте с источником.",
      currency,
    };
  return {
    priceRaw,
    priceMinor: minor,
    currency,
    nmc: minor / 100,
    priceIssue: currency ? undefined : "Уточните валюту НМЦ.",
  };
}

// The original manual field was denominated in RUB. Previous mail imports
// can have a currency only in the original invitation.
export function procurementCurrency(p: ProcurementData) {
  if (p.nmcCurrency !== undefined) return code(p.nmcCurrency);
  if (p.invitation && p.nmc && p.invitation.nmc === p.nmc)
    return code(p.invitation.currency || "");
  return "RUB";
}
export const rubleNmc = (p: ProcurementData) =>
  procurementCurrency(p) === "RUB" ? p.nmc : 0;

export function decodeInvitation(bytes: Uint8Array) {
  const header = new TextDecoder()
    .decode(bytes.subarray(0, 2048))
    .split(/\r?\n\r?\n/)[0];
  const charset = header.match(/charset\s*=\s*["']?([\w-]+)/i)?.[1];
  try {
    return new TextDecoder(charset || "utf-8", { fatal: true }).decode(bytes);
  } catch {
    if (!charset)
      return new TextDecoder("windows-1251", { fatal: true }).decode(bytes);
    throw new Error("Сверьте кодировку письма или выберите текстовую копию.");
  }
}

/** Plain substitution only. No DOM, script, styles or remote resource requests. */
export function htmlInvitation(html: string) {
  const names: Record<string, string> = {
    amp: "&",
    nbsp: " ",
    quot: '"',
    apos: "'",
    lt: "<",
    gt: ">",
    thinsp: " ",
    ensp: " ",
    emsp: " ",
    ndash: "–",
    mdash: "—",
    laquo: "«",
    raquo: "»",
  };
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(
      /<(script|style|head|iframe|object|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
      "",
    )
    .replace(
      /<(?:blockquote\b|div\b[^>]*(?:gmail_quote|divRplyFwdMsg))[^>]*>/gi,
      "\n> ",
    )
    .replace(/<\/?(?:br|p|div|tr|li|hr|h[1-6])\b[^>]*>/gi, "\n")
    .replace(/<\/t[dh]\s*>/gi, " ")
    .replace(/<[^>]*>/g, "")
    .replace(/&(#x[a-f0-9]+|#\d+|[a-z]+);/gi, (v, k: string) => {
      if (!k.startsWith("#")) return names[k.toLowerCase()] ?? v;
      const n =
        k[1].toLowerCase() === "x"
          ? parseInt(k.slice(2), 16)
          : Number(k.slice(1));
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
    })
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
}
