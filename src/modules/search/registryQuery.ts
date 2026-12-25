import type { SearchTool } from "./index";

export type RegistryField = "all" | "certificate" | "active-certificate" | "inn" | "contract-number";
export interface RegistryRequest {
  query: string;
  tool: SearchTool | "all";
  field: RegistryField;
}

const sections: [SearchTool, RegExp][] = [
  ["staff", /^(?:сотрудник[а-я]*|специалист[а-я]*|работник[а-я]*|кадр(?:ы|ах|ов)|персонал[ае]?)(?=\s|$|:)/iu],
  ["contracts", /^(?:договор[а-я]*|контракт[а-я]*|реестр договоров|опыт по договорам)(?=\s|$|:|№)/iu],
  ["counterparties", /^(?:контрагент[а-я]*|компани[а-я]+|заказчик[а-я]*|организаци[а-я]+|юрлиц[а-я]*|контакты компании)(?=\s|$|:)/iu],
  ["procurement", /^(?:закуп(?:к|ок)[а-я]*|тендер[а-я]*)(?=\s|$|:|№)/iu],
  ["proposals", /^(?:кп|коммерческ[а-я]+ предложени[а-я]+)(?=\s|$|:|№)/iu],
  ["calculator", /^расч[её]т[а-я]*(?=\s|$|:|№)/iu],
];
const location = /(?:^|\s)(?:в|из|по) (?:(?:нашей|наших|нашем|нашей рабочей|рабочей|локальной|внутренней) )?(?:баз[еы](?: данных)?|реестр(?:е|а|ах|ам)|справочник[ае]|рабочей папке)(?=\s|$|:)/iu;
const verb = /^(?:найди(?:те)?|поищи(?:те)?|покажи(?:те)?|отыщи(?:те)?|выведи(?:те)?|подбери(?:те)?|есть ли|поиск)(?:\s+|:\s*)/iu;
const certificate = /^(?:(действующ[а-я]*|актуальн[а-я]*|валидн[а-я]*) )?сертификат[а-я]*(?=\s|$|:|№)/iu;

function clean(value: string) {
  return value.trim().replace(/^[:№#\s]+/u, "").replace(/^(?:(?:ООО|АО|ПАО|ИП|ЗАО|ОАО)\s+)?[«“"](.+)[»”"]$/iu, "$1").trim();
}

/** Route explicit, single-line registry lookups only. Never infer a local command from an attachment or an inserted excerpt. */
export function parseRegistryRequest(message: string): RegistryRequest | undefined {
  const text = message.trim();
  if (!text || text.length > 240 || /[\r\n]/u.test(text)) return;
  let rest = text.replace(/\s+/gu, " ").replace(/[!?.]+$/u, "").replace(/^пожалуйста,? /iu, "")
    .replace(/,? пожалуйста,? /iu, " ").replace(/,? пожалуйста$/iu, "");
  const local = location.test(rest);
  const original = rest;
  rest = rest.replace(location, " ").trim().replace(/\s+/gu, " ")
    .replace(/^какие (сотрудники|специалисты) (?:имеют|с) /iu, "у кого есть ")
    .replace(/,? у котор(?:ого|ых) есть /iu, " с ");
  const who = /^(?:у кого|кто)(?: из (?:наших )?(?:сотрудников|специалистов|кадров))? (?:есть |имеет |с )?/iu;
  const byPerson = who.test(rest);
  if (!verb.test(rest) && !byPerson && original.search(location) !== 0) return;
  // Keep file analysis, external lookups and instructions such as “создай ... в базе” in the conversation.
  if (/(?:^|\s)(?:в интернете|в сети|онлайн|на сайте|в тексте|в приложении|в тз|в документ[ае]х?|в файл[ае]х?|во вложени[ия]х?|прикрепл[её]нн[а-я]*|загруженн[а-я]*|https?:\/\/|и (?:составь|подготовь|сравни|напиши|объясни|рассчитай|создай|проверь|заполни))/iu.test(rest)) return;
  rest = rest.replace(verb, "").replace(who, "").trim()
    .replace(/^(?:мне |у нас |всех? |наших? |карточк[уи] |данные о |информацию о )+/iu, "").replace(/^:\s*/u, "");
  rest = rest.replace(/^(?:по )?номер(?:у)? (?:договора|контракта)(?=\s|$|:|№)/iu, "договор №");
  const section = sections.find(([, pattern]) => pattern.test(rest.replace(/^в /iu, "")));
  let tool: RegistryRequest["tool"] = byPerson ? "staff" : section?.[0] ?? "all";
  if (section) rest = rest.replace(/^в /iu, "").replace(section[1], "").trim();
  rest = rest.replace(/^(?:по|с|со|для|на|о)\s+/iu, "").replace(/^:\s*/u, "");
  if (tool === "staff") rest = rest.replace(/^(?:фамилии|фио|имени) /iu, "");
  let field: RegistryField = "all";
  const cert = certificate.exec(rest);
  if (cert && (tool === "all" || tool === "staff")) {
    tool = "staff";
    field = cert[1] ? "active-certificate" : "certificate";
    rest = rest.slice(cert[0].length).trim();
  } else if (byPerson) {
    return;
  } else if (/^инн(?=$|[\s:№\d])/iu.test(rest) && (tool === "all" || tool === "counterparties")) {
    tool = "counterparties";
    field = "inn";
    rest = rest.replace(/^инн/iu, "").replace(/\s+/gu, "");
  } else if (tool === "contracts" && /^(?:[№#]|номер(?:у|ом)?(?:\s|:|$)|\d|[а-яa-z]{1,10}[-/]\d)/iu.test(rest) && !/^\d{4,6}\.\d+/u.test(rest)) {
    field = "contract-number";
    rest = rest.replace(/^номер(?:у|ом)?/iu, "");
  } else if (tool === "all" && !local) return;
  return { query: clean(rest), tool, field };
}
