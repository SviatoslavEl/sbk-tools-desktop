/** Lexicon changes invalidate the in-memory index. Rules never merge company ids. */
export const searchDictionaryVersion = 2;
export const exactAliases = [
  ["пентест", /пен[\s-]*тест(?:ировани[еяюи]|ами|ов|ам|ах|ом|а|у|е|ы)?|тестировани[еяюи]м?(?:\s+уязвимост[а-я]*(?:\s+[а-яa-z-]+){0,4}?)?\s+на\s+проникновени[еяюи]|pen[\s-]*test(?:ing|s)?|penetration[\s-]+test(?:ing|s)?/u],
  ["иб", /информационн(?:ая|ой|ую|ою)\s+безопасност(?:ь|и|ью)/u],
  ["ии", /искусственн(?:ый|ого|ым|ому|ом)\s+интеллект(?:а|ом|у|е)?/u],
  ["va", /анализ(?:а|ом|у)?\s+уязвимост(?:ей|и)|vulnerability\s+assessment/u],
] as const;
const aliases=exactAliases.map(([word,pattern])=>({word,re:new RegExp("(?<![\\p{L}\\d])(?:"+pattern.source+")(?![\\p{L}\\d])","gu")}));
const securityContext = /(?:^|\s)(?:иб|va|пентест|аудит|уязвимост[а-я]*|защищенн[а-я]*|кибербезопасност[а-я]*|security|инфраструктур[а-я]*)(?![\p{L}\d])/u;
const generic = /^(оказан|услуг|выполнен|работ|закуп|договор|постав|провед|организац|согласн|предоставл|осуществл|требован|проектн|наличи|обеспечени)/u;
const acronyms = new Set(["va","иб","ии","1с","pt","cissp","oscp","oswe","cisa","cism","ceh","iso","pci","dss","пентест","скзи"]);
const serviceKeywords = /(?:^|\s)(пентест|va|анализ\S*\s+защищенн\S*|аудит\S*\s+иб)(?=$|\s)/u;
const stop = /^(и|или|ли|по|для|на|из|от|к|с|в|за|об|о|без|под|при|не|to|of|the|for|and|no)$/;
export type TermMatch = { kind:"exact"|"adjacent"|"none"; matched:string[]; reason:string };
export const normalizeTerms=(value:string)=>String(value??"").replace(/№/gu," ").normalize("NFKC").toLowerCase().replace(/ё/g,"е")
  .replace(/[‐‑‒–—−]/g,"-").replace(/[«»“”"'„]/gu," ").replace(/(?<![\p{L}\d])1[\s-]*[cс](?![\p{L}\d])/gu,"1с")
  .replace(/(?<!\d)(\d{1,2})[./-](\d{1,2})[./-](\d{4})(?!\d)/gu,(_s,d,m,y)=>y+"-"+m.padStart(2,"0")+"-"+d.padStart(2,"0"))
  .replace(/(?<=\d)\s*([./-])\s*(?=\d)/gu,"$1").replace(/\s+/gu," ").trim();
function expand(text:string) {
  let expanded=normalizeTerms(text);
  for (const {re,word} of aliases) expanded=expanded.replace(re,word);
  // Keep the negation within a single clause. An independent positive mention still counts.
  return expanded.replace(/(?:^|(?<=[^\p{L}\d]))(?:без|кроме|исключая|не\s+включая|не\s+проводится|не\s+требуется)\s+(?:проведения\s+)?пентест(?![\p{L}\d])|(?<![\p{L}\d])пентест\s+(?:не\s+(?:проводится|предусмотрен|требуется|входит|включен)|исключен)/gu," ");
}
const part = /\d{4,6}\.\d+(?:[-:]\d{4})?|57580(?:[-:]\d{4})?|\d{4}-\d{2}-\d{2}|[\p{L}\d]+(?:[./][\p{L}\d]+)*/gu;
const words=(s:string)=>s.match(part)??[];
const base=(s:string)=>s.length>=5 && /^[а-я]+$/.test(s)?s.replace(/(?:иями|ами|ями|ыми|ими|его|ого|ому|ему|ую|ый|ий|ая|ое|ие|ые|ом|ой|ых|их|ов|ам|ям|ах|ях|ем|ий|ей|а|я|у|ю|ы|и|е|ь)$/u,""):s;
function agrees(query:string,value:string){
  if (query===value) return true;
  if (/^\d{4,6}\.\d+$/.test(query)) return value.startsWith(query+"-") || value.startsWith(query+":");
  if (query==="57580") return value.startsWith("57580.");
  if (query==="сбер") return /^(сбербанк[аеу]?|сбербанком|сбера|сберу|сбером)$/u.test(value);
  if (acronyms.has(query)||query.length<3||/[./-]/.test(query)) return false;
  if (/^\d+$/.test(query)) return query.length>=6 && /^\d+$/.test(value) && value.startsWith(query);
  if (/\d/.test(query)) return false;
  return (query.length>=3 && value.startsWith(query) && !/^[a-z]+$/.test(query)) || (base(query).length>=4 && base(query)===base(value));
}

export function prepareTerms(text:string) {
  const clean=expand(text);
  const contextual=securityContext.test(clean);
  const tokens=words(clean).map(w=>w==="pt" && contextual?"пентест":w);
  return {tokens, clean, service:serviceKeywords.exec(tokens.join(" "))?.[1]};
}
export type Prepared = ReturnType<typeof prepareTerms>;
export function compileTerms(query:string, options:{procurement?:boolean}={}) {
  const requested=prepareTerms(query);
  const tokens=[...new Set(requested.tokens.filter(t=>!(options.procurement && (stop.test(t)||generic.test(t)||t.length<2))))];
  const noTerms=!tokens.length && (!query.trim()||!!options.procurement);
  const ids = normalizeTerms(query).replace(/(?<!\d)\d{4,6}\.\d+(?:[-:]\d{4})?(?!\d)/gu," ").match(/(?<![\p{L}\d])(?:[a-zа-я]{1,6}\s*[-/]\s*)?\d+(?:\s*[-/]\s*[a-zа-я\d]+)+(?![\p{L}\d])/gu)?.map(n=>n.replace(/\s+/g,""));
  return (target: Prepared):TermMatch=>{
    if (noTerms) return {kind:"exact", matched:[],reason:"По фильтрам"};
    const matched=tokens.filter(t=>target.tokens.some(v=>agrees(t==="pt"?"пентест":t,v)));
    const sameNumber=!ids||ids.every(id=>target.clean.replace(/\s*([/-])\s*/gu,"$1").split(/[^a-zа-я\d./-]+/u).includes(id));
    if (matched.length>0 && matched.length===tokens.length && sameNumber) {
      return { kind:"exact",matched,reason:"Совпадают " + matched.join(", ") };
    }
    if (requested.service && target.service && requested.service!==target.service) {
      return {kind:"adjacent",matched,reason:"Смежная услуга «"+target.service+"». Нет точного подтверждения «"+requested.service+"»"};
    }
    return {kind:"none", matched, reason:"Нет совпадения всех значимых слов"};
  };
}
export function matchTerms(query:string,text:string,options?:{procurement?:boolean}) {
  return compileTerms(query,options)(prepareTerms(text));
}
