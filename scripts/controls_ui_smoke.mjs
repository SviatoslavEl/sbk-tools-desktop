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
    // Model an isolated preview folder and a cancelled native folder dialog.
    await page.route(/\/src\/lib\/files\.ts(?:\?.*)?$/,async route=>{
      const response=await route.fetch();
      const body=(await response.text()).replace(/async function chooseDirectory\([^)]*\)\s*\{/,header=>
        header+"window.qaDirectoryRequest = arguments[0]; return null;");
      await route.fulfill({response,body});
    });
    if(editor)await page.route(/\/src\/lib\/storage\.ts(?:\?.*)?$/,async route=>{
      const response=await route.fetch();
      const body=(await response.text())
        .replace("editor: true,", "editor: window.qaEditor ?? true,")
        .replace(/async function switchWorkspaceMode\([^)]*\)\s*\{/,header=>
          header+'window.qaEditor=arguments[0]; window.dispatchEvent(new Event("sbk-workspace-refresh")); return;');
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
          const second=await c.evaluate(e=>window.qaTarget(e));
          await c.click();
          assert.equal(await c.getAttribute("aria-expanded"),before);
          if(before==="false")assert.equal(await page.locator(".iw-chat:visible").count(),0);
          results.push([...second,"chat",1366,768]);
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
          const second=await b.evaluate(e=>window.qaTarget(e));
          await b.press("Enter");
          assert.equal(await state(),first==="ascending"?"descending":"ascending");
          results.push([...second,"sort",1366,768]);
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
      const btn=(name)=>page.getByRole("button",{name,exact:true});
      if(screen==="status"){
        const stamp=page.locator(".status-toolbar p");
        await stamp.filter({hasText:"Проверено:"}).waitFor();
        const old=await stamp.innerText();
        await page.clock.setFixedTime(new Date("2026-12-25T10:00:15Z"));
        await check(btn("Проверить сейчас"),"refresh",async c=>{
          await c.click();
          await stamp.filter({hasText:"13:00:15"}).waitFor();
          assert.notEqual(await stamp.innerText(),old);
          assert.equal(await c.isEnabled(),true);
        });
        await check(btn("Проверить данные"),"quality",async c=>{
          await c.click();
          const report=page.locator(".quality-report");
          await btn("Обновить проверку").waitFor();
          assert.match(await report.innerText(),/карточек [1-9]/);
          assert.match(await report.innerText(),/проверить наличие файлов на диске нельзя/);
          assert.equal((await report.innerText()).includes("Для сохранения решения нужен редактор"),!editor);
        });
        await check(btn("Настройки и резервные копии"),"backups",async c=>{
          await c.click();
          await page.locator(".backup-surface:visible").waitFor();
          assert.equal(await btn("Резервные копии").getAttribute("aria-pressed"),"true");
          await nav.nth(i).click();
          await page.locator(".status-toolbar").waitFor();
        });
      }
      if(screen==="settings"){
        const toggle=page.locator(".owner-panel-toggle");
        const panel=page.locator(".owner-panel");
        await check(toggle,"admin-expand",async c=>{
          await c.click();
          await panel.waitFor();
          assert.equal(await c.getAttribute("aria-expanded"),"true");
          await check(c, "admin-collapse", async expanded => {
            await expanded.press("Space");
            await panel.waitFor({state:"hidden"});
            assert.equal(await expanded.getAttribute("aria-expanded"),"false");
          });
        });
        const interval=page.locator("label:visible").filter({hasText:"Обновлять данные из общей папки"}).locator("select");
        await check(interval,"interval",async c=>{
          const initial=await c.inputValue();
          const values=await c.locator("option").evaluateAll(nodes=>nodes.map(e=>e.value));
          assert.deepEqual(values,["0","15","30","60","300"]);
          for(const value of [...values,initial]){
            await c.selectOption(value);
            assert.equal(await c.inputValue(),value);
            const saved=await page.evaluate(async()=>{
              const {readAccessTimers}=await import("/src/lib/sharedWorkspace.ts");
              return readAccessTimers("ProductData (режим предпросмотра)").refreshSeconds;
            });
            assert.equal(saved,Number(value));
          }
        });
        await check(btn("Подключить папку"),"directory-cancel",async c=>{
          await c.click();
          assert.equal(await page.evaluate(()=>window.qaDirectoryRequest),"Выберите папку для переносимых данных");
          assert.equal(await c.isEnabled(),true);
          assert.equal(await page.locator(".workspace-access-chip strong").innerText(),editor?"Режим редактора":"Режим просмотра");
        });
        await check(btn("Обновить сейчас"),"directory-refresh",async c=>{
          await c.click();
          await page.getByText("Статус общей папки и список резервных копий обновлены.",{exact:true}).waitFor();
          assert.equal(await c.isEnabled(),true);
        });
        const tryDisabled=async c=>{
          assert.ok(await c.isDisabled());
          await c.scrollIntoViewIfNeeded();
          const b=await c.boundingBox();
          const x=b.x+b.width/2,y=b.y+b.height/2;
          assert.ok(await c.evaluate((e,[x,y])=>e.contains(document.elementFromPoint(x,y)),[x,y]));
          await page.mouse.dblclick(x,y);
          assert.ok(await c.isDisabled());
          assert.equal(await page.locator(".workspace-access-chip strong").innerText(),editor?"Режим редактора":"Режим просмотра");
        };
        if(!editor){
          await check(btn("Открыть управление сеансом"),"owner-jump",async c=>{
            await c.click();
            await panel.waitFor();
            assert.ok(await toggle.evaluate(e=>document.activeElement===e));
            await toggle.click();
            await panel.waitFor({state:"hidden"});
          });
          await check(btn("Войти в режим редактирования"),"access-denied",tryDisabled);
        } else {
          const setup=btn("Включить вход по паролю");
          const field=page.locator("input[autocomplete=new-password]:visible").first();
          await check(field,"input-limits",async c=>{
            assert.equal(await c.getAttribute("type"),"password");
            for(const [length,valid] of [[5,false],[6,true],[128,true],[129,false],[12,true]]){
              const before = await c.evaluate(e=>window.qaTarget(e));
              await c.fill("я".repeat(length));
              assert.equal(await c.getAttribute("aria-invalid"),String(!valid));
              assert.equal(await setup.isEnabled(),valid);
              if (valid && before[4].includes("Пароль должен")) {
                assert.equal(await c.inputValue(), "я".repeat(length));
                assert.equal(await c.evaluate(e=>window.qaTarget(e)[4]),"Новый пароль рабочей папки");
                results.push([...before,"input-correct",1366,768]);
              }
            }
            await c.fill("  пробел");
            assert.ok(await setup.isDisabled());
            await check(c,"input-clear",async invalid=>{
              assert.match(await invalid.evaluate(e=>window.qaTarget(e)[4]),/Уберите пробелы/);
              await invalid.fill("");
              assert.equal(await invalid.inputValue(),"");
              assert.ok(await setup.isDisabled());
            });
          });
          await check(setup,"empty-denied",tryDisabled);
        }

        const sections=page.locator(".settings-sections button");
        assert.equal(await sections.count(),5);
        for(let index of [1,2,3,4,0]){
          await check(sections.nth(index),"section",async c=>{
            await c.press("Enter");
            assert.equal(await c.getAttribute("aria-pressed"),"true");
            assert.equal(await page.locator(".settings-sections button[aria-pressed=true]").count(),1);
            if(index===1)await page.locator("section[aria-label='Мои устройства']").waitFor();
            else assert.ok(await page.locator(".settings-grid > section:visible h2").count()>0);
          });
        }
      }
      if(screen==="about"){
        const info=page.getByLabel("Информация о сборке",{exact:true});
        await page.locator(".about-build-info summary").click();
        const expected=await info.inputValue();
        assert.match(expected,/3[.]2[.]1/);
        await check(info,"readonly",async t=>{
          await t.focus();
          await t.press("x");
          assert.equal(await t.evaluate(e=>e.readOnly),true);
          assert.equal(await t.inputValue(),expected);
        });
        await page.context().grantPermissions(["clipboard-read","clipboard-write"]);
        await check(btn("Скопировать информацию о сборке"),"copy",async c=>{
          await c.dblclick();
          await page.locator(".about-build-info [role=status]").filter({hasText:"скопирована"}).waitFor();
          const actual=await page.evaluate(()=>navigator.clipboard.readText());
          assert.equal(actual,expected);
        });
      }
      assert.equal(await page.locator(".page-symbol").getAttribute("data-tool"),screen);
    }
    if(editor){
      await page.locator(".sidebar nav").getByRole("button",{name:"Настройки",exact:true}).click();
      const release=page.getByRole("button",{name:"Перейти в режим просмотра",exact:true});
      const key=await release.evaluate(e=>window.qaTarget(e));
      await release.click();
      await page.locator(".workspace-access-chip strong").filter({hasText:"Режим просмотра"}).waitFor();
      await page.getByRole("button",{name:"Войти в режим редактирования",exact:true}).waitFor();
      assert.equal(await page.evaluate(()=>window.qaEditor),false);
      results.push([...key,"release-preview",1366,768]);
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
