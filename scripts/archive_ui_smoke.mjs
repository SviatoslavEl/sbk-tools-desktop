import { collectInteractions } from "./interaction_probe.mjs";
// Isolated Vite preview only. A new Chromium profile never uses the installed workspace.
import { createRequire } from "node:module";
import { strict as assert } from "node:assert";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
const { chromium } = createRequire(import.meta.url)("playwright");
const reports = process.env.SBK_UI_REPORTS || "test-results/archive";
mkdirSync(reports, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true });
const page = await browser.newPage({ viewport: { width: 1366, height: 768 }, locale: "ru-RU", timezoneId: "Europe/Moscow" });
await collectInteractions(page);
page.setDefaultTimeout(12000);
const errors = [];
page.on("pageerror", e => errors.push(e.message));
const button = (root, name) => root.getByRole("button", { name, exact: true });
const section = page.locator(".archive-section").filter({ hasText: "Кадры" });
const rows = section.locator(".archive-row");
const dialog = page.getByRole("dialog");
const key = "sbk-tools:records:staff";
const read = () => page.evaluate(key => JSON.parse(localStorage.getItem(key)), key);
const capture = name => page.screenshot({path:join(reports, "archive-"+name+".png")});
const seed = async (count) => {
  await page.evaluate(({key,count}) => {
    const data = Array.from({length:count}, (_, index) => ({
      id: "staff-" + index, title: "Тест №" + index + " «" + "Проверка".repeat(index === 1 ? 24 : 1) + "»",
      archived:true, createdAt:"2028-02-29T12:00:00Z", updatedAt:"2028-02-29T12:00:00Z",
      payload:{fullName:"Сотрудник " + index, documents:[], testLink:"source-" + index},
    }));
    localStorage.setItem(key,JSON.stringify(data));
    window.dispatchEvent(new Event("sbk-workspace-refresh"));
  }, {key,count});
  if(count) await rows.nth(count-1).waitFor();
  else await page.locator(".archive-empty").waitFor();
};
try {
  await page.addInitScript(() => localStorage.setItem("sbk-tools:last-tool","archive"));
  await page.goto("http://127.0.0.1:1428");
  await page.locator(".archive-empty").waitFor();
  await seed(3);
  const title = section.locator("summary");
  await title.press("Space"); await rows.first().waitFor({state:"hidden"});
  await title.press("Enter"); await rows.first().waitFor();
  await section.locator(".archive-select-all input").check();
  await rows.nth(1).locator("input").press("Space");
  await button(section,"Восстановить выбранные (2)").waitFor();
  for(const [width,height] of [[900,600],[1280,720],[1366,768],[1536,864],[1920,1080],[2560,1440],[3840,2160],[920,1080],[1920,600]]) {
    await page.setViewportSize({width,height});
    await page.evaluate(async () => {await document.fonts.ready; await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));});
    const overflow = await section.evaluate(root => [root,...root.querySelectorAll("summary,.archive-row,.archive-row>div,.archive-section-actions,button")]
      .filter(el=>el.clientWidth && el.scrollWidth>el.clientWidth+2).map(el=>[el.className,el.clientWidth,el.scrollWidth]));
    assert.deepEqual(overflow,[],String(width)+" px "+JSON.stringify(overflow));
    if(width === 900 || width === 1920 && height === 1080) await capture(width+"x"+height);
  }
  await page.setViewportSize({width:900,height:600});
  const original = await read();
  for(const method of ["Escape","Отмена","Закрыть"]) {
    await button(rows.nth(1),"Удалить навсегда").click();
    await dialog.waitFor();
    assert.ok((await dialog.innerText()).includes(original[1].title));
    if(method === "Escape") {
      await page.keyboard.press("Tab"); await page.keyboard.press("Shift+Tab");
      assert.ok(await dialog.evaluate(el=>el.contains(document.activeElement)));
      await capture("confirm-900x600");
      await page.keyboard.press("Escape");
    } else if (method === "Закрыть") await dialog.locator(".dialog-header button[aria-label^='Закрыть']").first().click();
    else await button(dialog,"Отмена").click();
    await dialog.waitFor({state:"hidden"});
    assert.deepEqual(await read(),original);
  }
  await button(section,"Восстановить выбранные (2)").click();
  await button(dialog,"Восстановить").click();
  await dialog.waitFor({state:"hidden"});
  await page.reload(); await rows.first().waitFor();
  assert.equal(await rows.count(),1);
  assert.deepEqual((await read()).map(row=>row.archived),[false,true,false]);
  assert.deepEqual((await read()).map(row=>row.payload),original.map(row=>row.payload));
  for (const index of [0,1,2]) {
    await seed(3);
    await button(rows.nth(index),"Восстановить").hover();
    await button(rows.nth(index),"Восстановить").press("Enter");
    await rows.nth(2).waitFor({state:"hidden"});
    assert.deepEqual((await read()).filter(row=>!row.archived).map(row=>row.id),["staff-"+index]);
    await seed(3);
    await button(rows.nth(index),"Удалить навсегда").click();
    await button(dialog,"Удалить").click();
    await dialog.waitFor({state:"hidden"});
    assert.deepEqual((await read()).map(row=>row.id),original.filter((_,i)=>i!==index).map(row=>row.id));
  }
  await seed(3);
  await section.locator(".archive-select-all input").check();
  await button(section,"Удалить выбранные").click();
  await button(dialog,"Удалить").click();
  await page.locator(".archive-empty").waitFor();
  assert.deepEqual(await read(),[]);
  const start = Date.now();
  await seed(750);
  await rows.last().scrollIntoViewIfNeeded();
  console.log("Archive preview: seeded 750 rows and reached last row in", Date.now()-start,"ms");
  assert.deepEqual(errors,[]);
  console.log("Archive preview: nine viewport sizes, keyboard, cancellations, first/middle/last actions, bulk restore/delete, reload passed");
} finally {
  await browser.close();
}
