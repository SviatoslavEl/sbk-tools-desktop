// Test-only event ledger. Do not collect input values, file paths or environment data.
import { gzipSync } from "node:zlib";
const evidence = new Map();
export function emitQa(name, value) {
  const serialized=gzipSync(JSON.stringify(value)).toString("base64");
  for(let i=0;i<serialized.length;i+=5000) console.log(name,i,serialized.slice(i,i+5000));
}
process.on("exit",()=>{if(evidence.size) emitQa("QA_EVENTS",[...evidence.values()]);});
export async function collectInteractions(page) {
  page.on("console", msg=>{
    if(msg.type()!=="debug" || !msg.text().startsWith("UI_TEST:"))return;
    const event=JSON.parse(msg.text().slice(8));
    const key=event.slice(0,5).join("|");
    if(!evidence.has(key)) evidence.set(key,event);
  });
  await page.addInitScript(()=>{
    if(!/^http:\/\/127\.0\.0\.1:1428$/.test(location.origin))return;
    const selector="button, input:not([type=hidden]), textarea, select, summary, a[href], [role=button], [role=switch], [role=tab], [contenteditable=true]";
    function describe(e) {
      const area=e.closest('[role=dialog],dialog,.sidebar,.topbar,.drawer,.pay-tabs,.pc-tabs,.pay-filters,table,form,.tool-content,.workspace');
      const section=area?.matches(".tool-content,.workspace") ? document.querySelector(".topbar h1") : area?.querySelector("h2,h3,legend");
      const areaTitle=area?.getAttribute("aria-label")||(section?.getClientRects().length ? section.textContent : null)||area?.classList[0]||area?.tagName||"Окно";
      const caption=e.labels?.[0]?.cloneNode(true);
      caption?.querySelectorAll('input,button,select,option,textarea').forEach(child=>child.remove());
      const label=e.getAttribute("aria-label")||e.getAttribute("title")||caption?.textContent?.trim()||e.getAttribute("placeholder")||e.innerText||(e.tagName==="BUTTON" && e.textContent?.trim())||e.name||e.id||e.classList[0]||"Без подписи";
      const compact=s=>String(s).replace(/\s+/g," ").trim().slice(0,120);
      const mode=document.querySelector(".workspace-access-chip strong")?.textContent||"Запуск";
      const tool=document.querySelector(".page-symbol")?.dataset.tool||"global";
      return [tool, mode, compact(areaTitle), e.tagName==="INPUT"?e.type:e.tagName.toLowerCase(), compact(label)];
    }
    window.qaTarget=describe;
    window.qaControls=()=>Array.from(document.querySelectorAll(selector)).filter(e=>e.getClientRects().length&&getComputedStyle(e).visibility!=="hidden").map(e=>[...describe(e),e.closest("details:not([open])")&&!e.closest("summary")?"после раскрытия":e.matches(":disabled")||!!e.closest("[inert]")?"недоступен":"доступен",innerWidth,innerHeight]);
    for(const action of ["click","change","input","toggle"]) document.addEventListener(action, event=>{
      const e=event.target?.closest?.(selector);
      if(e && event.isTrusted && !e.matches(":disabled") && !e.closest("[inert]")) console.debug("UI_TEST:"+JSON.stringify([...describe(e),action,innerWidth,innerHeight]));
    },true);
  });
}
