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
const browser = await chromium.launch({executablePath:process.env.CHROME_BIN, args:["--lang=ru-RU"]});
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
        const metrics=await page.evaluate(screen=>{
          if (screen==="calculator" || screen==="dashboard") {
            const field = document.querySelector(screen==="calculator" ? ".calc-inputs input" : ".dashboard-module");
            const box = field?.getBoundingClientRect();
            if (!box) throw new Error("Missing content for comparison");
            return {fieldWidth:box.width, fieldHeight:box.height, pageOverflow:document.documentElement.scrollWidth-window.innerWidth};
          }
          // A modal obscures the stages behind it. Count its results, not those rows.
          const table = document.querySelector(screen === "search" ? ".global-search-results" : ".pay-root table");
          if (!table) throw new Error("Missing visible table or search results");
          const rows = table.querySelectorAll(screen === "search" ? ".search-result-row" : ":scope > tbody > tr");
          const headers = table.querySelectorAll(":scope > thead > tr > th");
          let top = Math.max(0, ...Array.from(headers, th => th.getBoundingClientRect().bottom));
          let bottom = innerHeight;
          // Clip to every actual scrollport, excluding borders and the horizontal scrollbar.
          for (let box = table; box; box = box.parentElement) {
            if (getComputedStyle(box).overflowY === "visible") continue;
            const y = box.getBoundingClientRect().top + box.clientTop;
            top = Math.max(top, y);
            bottom = Math.min(bottom, y + box.clientHeight);
          }
          const fullRows = Array.from(rows).filter(row => {
            const rect = row.getBoundingClientRect();
            return rect.height > 0 && rect.top >= top && rect.bottom <= bottom;
          });
          const heading = document.querySelector(".pay-root > .pay-heading");
          const tabs = heading?.querySelector(".pay-tabs")?.getBoundingClientRect();
          const excel = heading?.querySelector(".pay-export")?.getBoundingClientRect();
          const exportAligned = tabs && excel ? tabs.top < excel.bottom && excel.top < tabs.bottom : null;
          const pageOverflow=document.documentElement.scrollWidth-window.innerWidth;
          return {rows:fullRows.length, pageOverflow, exportAligned, locale:navigator.language,
            dateLocale:Intl.DateTimeFormat().resolvedOptions().locale, documentLanguage:document.documentElement.lang};
        },screen);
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
        if (screen === "registry" && phase === "current") {
          assert.equal(metrics.exportAligned, true, "Excel has wrapped below the registry tabs");
          assert.ok(metrics.rows >= (width === 1280 ? 4 : 8), "Too few fully visible contracts");
        }
        if (screen === "search") assert.equal(metrics.rows, 1, "Expected one fully visible search result");
        if (screen === "card") assert.equal(metrics.rows, 2, "Both stages must be visible");
      };
      await button("Договоры и этапы").click();
      await page.locator(".pay-root tbody tr").first().waitFor();
      await shot("registry");
      if (phase==="current") {
        const dates = page.locator(".pay-period-date input[type=date]");
        const sizes = await dates.evaluateAll(inputs => inputs.map(input => {
          const text = input.nextElementSibling;
          const field = input.getBoundingClientRect();
          const value = text.getBoundingClientRect();
          return {
            date: text.textContent, width: field.width, height: field.height,
            fits: value.width > 0 && value.left >= field.left && value.right <= field.right - 24
              && value.top >= field.top && value.bottom <= field.bottom,
            native: typeof input.showPicker === "function" && getComputedStyle(text).pointerEvents === "none"
          };
        }));
        console.log("QA_PERIOD", width, JSON.stringify(sizes));
        assert.deepEqual(sizes.map(s => s.date), ["25.12.2026", "01.12.2026", "31.12.2026"]);
        assert.ok(sizes.every(s => s.native && s.fits && s.height===32), "Date overlaps the calendar or field edge");
        const day = dates.first();
        await day.focus();
        assert.ok(await day.evaluate(el => el.matches(":focus") && !el.nextElementSibling.getClientRects().length));
        await page.keyboard.press("ArrowDown");
        assert.notEqual(await day.inputValue(), "2026-12-25");
        await page.keyboard.press("ArrowUp");
        assert.equal(await day.inputValue(), "2026-12-25");
        await day.blur();
        await page.getByText("25.12.2026", {exact:true}).and(page.locator(".pay-period-date span")).waitFor();
      }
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
      if (phase==="current") {
        const result = page.locator(".global-search-results").getByRole("button", {name:/Договоры.*00042/});
        assert.equal(await result.count(), 1, "The button must keep its section in the accessible name");
        assert.ok(await result.locator(".search-result-context").evaluate(el =>
          getComputedStyle(el).clipPath !== "none" && el.textContent === "Договоры"));
      }
      await page.keyboard.press("Escape");
      await page.locator(".global-search").waitFor({state:"hidden"});
      if (phase==="current") {
        const folder = button("Открыть настройки рабочей папки");
        const tooltip = page.locator("#sidebar-workspace-path");
        assert.ok(await folder.locator("strong").evaluate(el => el.scrollHeight <= el.clientHeight + 1));
        await folder.hover();
        await tooltip.waitFor();
        assert.equal(await folder.getAttribute("aria-describedby"), await tooltip.getAttribute("id"));
        assert.equal(await tooltip.locator("div").textContent(), await folder.locator("strong").textContent());
        await page.mouse.move(1,1);
        await tooltip.waitFor({state:"hidden"});
        await page.locator(".settings-nav button").last().focus();
        await page.keyboard.press("Tab");
        await tooltip.waitFor();
        assert.ok(await folder.evaluate(el => el.matches(":focus-visible")));
        // Stretch the demo tooltip only, leaving the workspace and saved settings intact.
        await page.setViewportSize({width:650, height:410});
        await tooltip.locator("div").evaluate(el => {el.textContent = "Папка/" + "ю".repeat(1600) + "/Данные";});
        assert.ok(await tooltip.evaluate(el => {
          const r = el.getBoundingClientRect();
          return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight &&
            el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight > el.clientHeight;
        }));
        await page.keyboard.press("PageDown");
        assert.ok(await tooltip.evaluate(el => el.scrollTop > 0));
        await page.keyboard.press("Escape");
        await tooltip.waitFor({state:"hidden"});
        assert.ok(await folder.evaluate(el => document.activeElement === el));
      }
      await page.setViewportSize({width,height});
      const nav=label=>page.locator(".sidebar nav").getByRole("button",{name:label,exact:true});
      await nav("Главная").click();
      await page.locator(".dashboard-module").waitFor();
      await shot("dashboard");
      await nav("Калькулятор").click();
      const calculator=page.locator(".calculator-session");
      await calculator.locator(".calc-inputs input").first().fill("100000");
      await calculator.locator(".calc-inputs input").nth(1).fill("20");
      await calculator.getByRole("button",{name:"Экспертный режим",exact:true}).click();
      await calculator.getByRole("button",{name:"Пошаговый расчёт",exact:true}).click();
      await calculator.locator(".calculator-guide").waitFor();
      await shot("calculator");
      if (phase==="current") assert.ok(results.at(-1).fieldHeight>0 && results.at(-1).fieldWidth>0);
      await page.close();
    }
  }
  writeFileSync(join(dir,"metrics.json"),JSON.stringify(results,null,2));
  assert.deepEqual(errors,[]);
} finally { await browser.close(); }
