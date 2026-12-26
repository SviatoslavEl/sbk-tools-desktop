// The two servers use clean browser contexts with the very same synthetic fixtures.
import { createRequire } from "node:module";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { strict as assert } from "node:assert";
const { chromium } = createRequire(import.meta.url)("playwright");
const dir = process.env.SBK_UI_REPORTS;
mkdirSync(dir, {recursive:true});
const { records: [first], ledger, companies } = JSON.parse(readFileSync(process.env.SBK_PAYMENT_FIXTURE, "utf8"));
const records = [first, ...Array.from({length: 24}, (_,i) => ({
  ...first, id: "demo-item-" + i, title: "Тестовый договор " + (i+1),
  payload: { ...first.payload, number: "ПР-" + (100 + i), customer: "АО «Пример " + (i+1) + "»",
    paidAmount: 0, amount: 350000 + 72000 * i, payments: undefined, currency: "RUB",
    paymentStatus: "Не оплачено", paymentActualDate: "", paymentPlannedDate: "2027-01-21" },
}))];
const browser = await chromium.launch({executablePath:process.env.CHROME_BIN});
const results=[];
const errors=[];
try {
  for (const [phase, port] of [["base",1429],["current",1428]]) {
    for (const [width, height] of [[1280,720],[1920,1080]]) {
      const page = await browser.newPage({viewport:{width,height},locale:"ru-RU",timezoneId:"Europe/Moscow",deviceScaleFactor:1});
      page.setDefaultTimeout(15000);
      page.on("pageerror",e=>errors.push(String(e)));
      await page.clock.setFixedTime(new Date("2026-12-25T10:00:00Z"));
      await page.addInitScript(({records,ledger,companies}) => {
        localStorage.setItem("sbk-tools:last-tool","payments");
        localStorage.setItem("sbk-tools:records:contract-experience",JSON.stringify(records));
        for(const [key,value] of [["payments-ledger-v1",ledger],["company-directory-v1",companies]])
          localStorage.setItem("sbk-tools:draft:contract-experience:"+key, JSON.stringify({value,savedAt:new Date().toISOString()}));
      },{records,ledger,companies});
      const t=Date.now();
      await page.goto("http://127.0.0.1:"+port);
      await page.locator(".pay-top").waitFor();
      const loadMs=Date.now()-t;
      const button=name=>page.getByRole("button",{name,exact:true});
      const shot=async screen=>{
        await page.mouse.move(1,1);
        await page.evaluate(async()=>{ await document.fonts.ready; await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));});
        await page.waitForTimeout(240);
        const metrics=await page.evaluate(()=>{
          const table=document.querySelector(".pay-root table");
          const rows=Array.from(table?.querySelectorAll("tbody > tr")||[]).map(r=>r.getBoundingClientRect());
          const pageOverflow=document.documentElement.scrollWidth-window.innerWidth;
          return {rows:rows.filter(r=>r.height>0&&r.top>=0&&r.bottom<=innerHeight).length, pageOverflow};
        });
        const name=phase+"-"+screen+"-"+width;
        const data=await page.screenshot({path:join(dir,name+".jpg"),type:"jpeg",quality:90,animations:"disabled"});
        const result={name,screen,phase,width,height,loadMs,...metrics};
        results.push(result);
        console.log("QA_METRIC", JSON.stringify(result));
        // Inline a compact preview of the synthetic screen for reviewing logs in isolated environments.
        const preview=await page.screenshot({type:"jpeg",quality:73,animations:"disabled"});
        const encoded=preview.toString("base64");
        for(let i=0;i<encoded.length;i+=6000)console.log("QA_PREVIEW "+name+" "+i+" "+encoded.slice(i,i+6000));
        assert.ok(data.length>10000);
        assert.equal(metrics.pageOverflow,0);
      };
      await button("Договоры и этапы").click();
      await page.locator(".pay-root tbody tr").first().waitFor();
      await shot("registry");
      await page.locator(".pay-root tbody tr").filter({hasText:"00042"}).first().locator("button").first().click();
      await page.locator(".pc-detail-view").waitFor();
      if (phase==="current") {
        const dates = page.locator(".pc-stages .pc-date");
        assert.ok(await dates.count()>=4);
        assert.ok(await dates.evaluateAll(items=>items.every(td=>{
          const range=document.createRange();
          range.selectNodeContents(td);
          return range.getClientRects().length===1;
        })), "A date wraps across lines");
      }
      await shot("card");
      await button("Глобальный поиск").click();
      await page.locator(".global-search input").first().fill("00042");
      await page.locator(".search-result").first().waitFor();
      await shot("search");
      await page.keyboard.press("Escape");
      await page.locator(".global-search").waitFor({state:"hidden"});
      await page.close();
    }
  }
  writeFileSync(join(dir,"metrics.json"),JSON.stringify(results,null,2));
  assert.deepEqual(errors,[]);
} finally { await browser.close(); }
