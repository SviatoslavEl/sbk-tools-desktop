// Keyboard, toggle state and sort direction. Records only assertions that pass.
import { collectInteractions,emitQa } from "./interaction_probe.mjs";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const {chromium}=createRequire(import.meta.url)("playwright");
const browser=await chromium.launch({executablePath:process.env.CHROME_BIN});
const results=[], errors=[], pending=[];
try {
  for (const editor of [false,true]) {
    const page=await browser.newPage({viewport:{width:1366,height:768},timezoneId:"Europe/Moscow",locale:"ru-RU"});
    await collectInteractions(page);
    page.setDefaultTimeout(4000);
    page.on("pageerror", e=>errors.push(String(e)));
    await page.clock.setFixedTime(new Date("2026-12-25T10:00:00Z"));
    await page.addInitScript(({records,ledger,companies})=>{
      localStorage.setItem("sbk-tools:last-tool","dashboard");
      localStorage.setItem("sbk-tools:records:contract-experience",JSON.stringify(records));
      for(const [key,value] of [["payments-ledger-v1",ledger],["company-directory-v1",companies]])
        localStorage.setItem("sbk-tools:draft:contract-experience:"+key,JSON.stringify({value,savedAt:new Date().toISOString()}));
    },JSON.parse(readFileSync(process.env.SBK_PAYMENT_FIXTURE,"utf8")));
    if(!editor)await page.route(/\/src\/lib\/storage\.ts(?:\?.*)?$/,async route=>{
      const response=await route.fetch();
      const body=(await response.text()).replace("editor: true,","editor: false,");
      await route.fulfill({response,body});
    });
    await page.goto("http://127.0.0.1:1428");
    await page.locator(".dashboard-module").waitFor();
    assert.equal(await page.locator(".workspace-access-chip strong").innerText(),editor?"Режим редактора":"Режим просмотра");
    const nav=page.locator(".sidebar nav button[aria-label]");
    assert.equal(await nav.count(),14);
    for(let i=0;i<14;i++){
      await nav.nth(i).click();
      await page.waitForTimeout(380);
      const screen=await page.locator(".page-symbol").getAttribute("data-tool");
      const check=async(control,action,run)=>{
        const id=await control.evaluate(e=>window.qaTarget(e));
        assert.equal(id[0],screen);
        console.log("Verify",editor,screen,action,id[4].slice(0,40));
        try{
          await run(control);
          results.push([...id,action,1366,768]);
        }catch(e){ pending.push([screen,editor,id[4].slice(0,50),e.message.slice(0,350)]); }
      };
      await check(page.locator("a.skip-link"),"skip",async link=>{
        await link.focus();
        await link.press("Enter");
        await page.waitForFunction(()=>document.activeElement?.id==="main-content");
      });
      const chat=page.locator(".workspace-chat-button:visible");
      if(await chat.count()){
        await check(chat,"chat",async c=>{
          const before=await c.getAttribute("aria-expanded");
          await c.click();
          assert.notEqual(await c.getAttribute("aria-expanded"),before);
          if(before==="false")await page.locator(".iw-chat:visible").first().waitFor();
          await c.click();
          assert.equal(await c.getAttribute("aria-expanded"),before);
          if(before==="false")assert.equal(await page.locator(".iw-chat:visible").count(),0);
        });
      }
      const buttons=page.locator(".sortable-header:visible");
      for(let j=0;j<await buttons.count();j++){
        await check(buttons.nth(j),"sort",async b=>{
          const state=()=>b.evaluate(e=>e.closest("th").getAttribute("aria-sort"));
          const before=await state();
          await b.click();
          const first=await state();
          assert.ok(["ascending","descending"].includes(first));
          assert.notEqual(first,before);
          assert.equal(await b.getAttribute("aria-pressed"),"true");
          assert.equal(await b.evaluate(e=>e.closest("table").querySelectorAll('th[aria-sort="ascending"],th[aria-sort="descending"]').length),1);
          await b.press("Enter");
          assert.equal(await state(),first==="ascending"?"descending":"ascending");
        });
      }
      for(const summary of await page.locator("details > summary:visible").elementHandles()){
        if(!await summary.isVisible())continue;
        await check(summary,"details",async s=>{
          const expanded=()=>s.evaluate(e=>e.parentElement.open);
          const old=await expanded();
          await s.press("Enter");
          assert.equal(await expanded(),!old);
          await s.press("Space");
          assert.equal(await expanded(),old);
        });
      }
      assert.equal(await page.locator(".page-symbol").getAttribute("data-tool"),screen);
    }
    await page.close();
  }
  assert.deepEqual(errors,[]);
  console.log("Verified",results.length,"Pending",JSON.stringify(pending));
  assert.deepEqual(pending,[]);
} finally {
  emitQa("QA_VERIFIED",results);
  await browser.close();
}
