import { collectInteractions,emitQa } from "./interaction_probe.mjs";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
const {chromium}=createRequire(import.meta.url)("playwright");
const browser=await chromium.launch({executablePath:process.env.CHROME_BIN});
const results=[], errors=[];
try {
  for (const editor of [false,true]) {
    const page=await browser.newPage({viewport:{width:1366,height:768},timezoneId:"Europe/Moscow",locale:"ru-RU"});
    await collectInteractions(page);
    page.setDefaultTimeout(7500);
    page.on("pageerror", e=>errors.push(String(e)));
    if (!editor) await page.route(/\/src\/lib\/storage\.ts(?:\?.*)?$/,async route=>{
      const response=await route.fetch();
      const body=(await response.text()).replace("editor: true,","editor: false,");
      await route.fulfill({response,body});
    });
    await page.goto("http://127.0.0.1:1428");
    await page.locator(".dashboard-module").waitFor();
    const before=await page.evaluate(async()=>{
      const { demoProcurements } = await import("/src/modules/procurement/demo.ts");
      const rows=demoProcurements().map(({id,item},i)=>{
        const title="Учебная заявка 00"+(i+1);
        return {id,title,payload:{...item,name:title},archived:false,createdAt:"2026-01-01T10:00:00Z",
          updatedAt:i===1?"2026-01-03T10:00:00Z":"2026-01-02T10:00:00Z"};
      });
      localStorage.setItem("sbk-tools:records:procurement",JSON.stringify(rows));
      return JSON.stringify(rows);
    });
    await page.reload();
    await page.locator(".dashboard-module").waitFor();
    assert.equal(await page.locator(".workspace-access-chip strong").innerText(),editor?"Режим редактора":"Режим просмотра");
    const selectors=".sidebar nav button[aria-label]";
    const labels=await page.locator(selectors).evaluateAll(elements=>elements.map(e=>e.getAttribute("aria-label")));
    assert.equal(labels.length,14);
    const nav=label=>page.locator(".sidebar nav").getByRole("button",{name:label,exact:true});
    const active=()=>page.locator(".page-symbol").getAttribute("data-tool");
    const click=async (button,assertion)=>{
      const key=await button.evaluate(e=>window.qaTarget(e));
      await button.click();
      await assertion();
      results.push([...key,"click",1366,768]);
    };
    for (const label of labels) {
      await nav(label).click();
      assert.equal(await nav(label).getAttribute("aria-current"),"page");
      const id=await active();
      const title=await page.locator(".topbar h1").textContent();
      console.log("Checking navigation",editor,label,title);
      for (const command of labels) {
        const button=nav(command);
        await click(button,async()=>{
          assert.equal(await page.locator(".sidebar nav [aria-current=page]").getAttribute("aria-label"),command);
          assert.equal(await page.locator(".sidebar nav [aria-current=page]").count(),1);
          assert.equal((await active())===id,label===command);
          assert.ok(await page.locator(".topbar h1").textContent());
        });
        if(command!==label)await nav(label).click();
        assert.equal(await active(),id);
      }
      const toggle=page.locator(".collapse-button");
      for(const value of ["false","true"])await click(toggle,async()=>assert.equal(await toggle.getAttribute("aria-expanded"),value));
      for(const [selector,expected] of [[".global-search-button","Поиск по рабочей папке"],[".network-diagnostics-button","Связь и диагностика"],[".help-button","Справка: "+title]]){
        const opener=page.locator(selector);
        await click(opener,async()=>{
          const dialog=page.getByRole("dialog",{name:expected,exact:true});
          await dialog.waitFor();
          assert.ok((await dialog.innerText()).length>expected.length);
          await page.keyboard.press("Escape");
          await dialog.waitFor({state:"hidden"});
          assert.equal(await active(),id);
        });
      }
      for(const control of [".sidebar-workspace",".workspace-access-chip"]){
        await click(page.locator(control),async()=>assert.equal(await active(),"settings"));
        await nav(label).click();
        assert.equal(await active(),id);
      }
    }
    // Playwright's physical keys use a US layout. Check Russian event values
    // separately before running the original physical shortcut routes.
    const russianSearch = (target, metaKey) => target.evaluate((element, metaKey) => {
      const event = new KeyboardEvent("keydown", { key:"л", code:"KeyK", ctrlKey:!metaKey, metaKey, bubbles:true, cancelable:true });
      element.dispatchEvent(event);
      return event.defaultPrevented;
    },metaKey);
    for (const i of [1,2,3]){
      const home = nav("Главная");
      await home.click();
      const search=page.locator(".global-search");
      if (i!==1) {
        assert.equal(await russianSearch(home,i===3),true);
        await search.waitFor();
        await page.keyboard.press("Escape");
        await search.waitFor({state:"hidden"});
        await home.focus();
      }
      await page.keyboard.press("Control+k");
      const term=search.locator("input").first();
      const scope=search.locator("select").first();
      const termKey=await term.evaluate(e=>window.qaTarget(e));
      await term.fill("Учебная заявка 003");
      await search.locator(".search-result strong").filter({hasText:"Учебная заявка 003"}).waitFor();
      assert.deepEqual(await search.locator(".search-result strong").allTextContents(),["Учебная заявка 003"]);
      results.push([...termKey,"search-query",1366,768]);
      await term.fill("Учебная заявка");
      const scopeKey=await scope.evaluate(e=>window.qaTarget(e));
      await scope.selectOption("procurement");
      assert.equal(await scope.inputValue(),"procurement");
      await search.locator(".search-result").nth(2).waitFor();
      // Ties by title, after the more recently updated entry. Verify the
      // visible row before the physical click as well as the received record.
      const order=[2,1,3].map(n=>"Учебная заявка 00"+n);
      assert.deepEqual(await search.locator(".search-result strong").allTextContents(),order);
      results.push([...scopeKey,"search-scope",1366,768]);
      const title=order[i-1];
      await click(search.locator(".search-result").nth(i-1),async()=>{
        await page.locator(".procurement-drawer").waitFor();
        assert.equal(await page.locator(".bid-heading h2").innerText(),title);
        assert.equal(await page.locator(".procurement-fields").evaluate(e=>e.disabled),!editor);
        const closeCard=page.getByRole("button",{name:"Закрыть карточку закупки"});
        assert.equal(await russianSearch(closeCard,i===3),false);
        assert.equal(await search.count(),0);
        await closeCard.click();
        await page.locator(".procurement-drawer").waitFor({state:"hidden"});
        assert.equal(await active(),"procurement");
      });
      console.log("Opened correct procurement",title,editor);
    }
    assert.equal(await page.evaluate(()=>localStorage.getItem("sbk-tools:records:procurement")),before);
    await page.close();
  }
  assert.deepEqual(errors,[]);
  assert.equal(results.length,(14*21+9)*2);
} finally {
  emitQa("QA_VERIFIED",results);
  await browser.close();
}
