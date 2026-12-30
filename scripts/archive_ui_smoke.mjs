// Isolated Vite preview. Each role gets its own disposable Chromium profile.
import { collectInteractions, emitQa } from "./interaction_probe.mjs";
import { createRequire } from "node:module";
import { strict as assert } from "node:assert";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const { chromium } = createRequire(import.meta.url)("playwright");
const reports = process.env.SBK_UI_REPORTS || "test-results/archive";
mkdirSync(reports, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true });
const results = [], failures = [];
const key = "sbk-tools:records:staff";
const button = (root, name) => root.getByRole("button", { name, exact: true });
const press = value => control => control.press(value);
const hidden = control => control.waitFor({ state: "hidden" });
const removeTitle = "Удалить выбранные записи навсегда?";
const restoreTitle = "Восстановить выбранные записи?";
const viewport = { width: 1366, height: 768 };
const sizes = [[900,600],[1280,720],[1366,768],[1536,864],[1920,1080],[2560,1440],[3840,2160],[920,1080],[1920,600]];

async function run(editor) {
  const page = await browser.newPage({ viewport, locale: "ru-RU", timezoneId: "Europe/Moscow" });
  await collectInteractions(page);
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  const mode = editor ? "Режим редактора" : "Режим просмотра";
  const archive = page.locator(".archive-grid");
  const section = archive.locator(".archive-section").filter({ hasText: "Кадры" });
  const rows = section.locator(".archive-row");
  const selectAll = section.locator(".archive-select-all input");
  const selected = () => rows.locator("input").evaluateAll(inputs => inputs.map(input => input.checked));
  const dialog = page.getByRole("dialog");
  const read = () => page.evaluate(k => JSON.parse(localStorage.getItem(k)), key);
  const capture = name => page.screenshot({path:join(reports, "archive-"+(editor ? "" : "viewer-")+name+".png")});

  // Keep the actual target and dimensions before an action can remove the control.
  // Emit a verification only once its own assertions and page-error check pass.
  async function check(control, action, post, execute = c => c.click()) {
    const identity = await control.evaluate(e => window.qaTarget(e));
    assert.deepEqual(identity.slice(0, 2), ["archive", mode]);
    const { width, height } = page.viewportSize();
    console.log("Archive", mode, identity[4].slice(0, 42), action);
    await execute(control);
    await post();
    assert.deepEqual(errors, []);
    results.push([...identity, action, width, height]);
  }

  async function expectRows(expected) {
    if (!expected.length) {
      await archive.locator(".archive-empty").waitFor();
      assert.equal(await archive.locator(".archive-section").count(), 0);
      return;
    }
    await rows.nth(expected.length - 1).waitFor();
    assert.deepEqual(await rows.locator("strong").allTextContents(), expected.map(row => row.title));
    assert.equal(await section.locator(".archive-section-count").innerText(), String(expected.length));
    assert.equal(await archive.locator(".archive-summary strong").innerText(), String(expected.length));
  }

  async function seed(count) {
    const data = Array.from({length:count}, (_, index) => ({
      id: "staff-" + index, title: "Тест №" + index + " «" + "Проверка".repeat(index === 1 ? 24 : 1) + "»",
      archived:true, createdAt:"2028-02-29T12:00:00Z", updatedAt:"2028-02-29T12:00:00Z",
      payload:{fullName:"Сотрудник " + index, documents:[], testLink:"source-" + index},
    }));
    await page.evaluate(({key,data}) => {
      localStorage.setItem(key,JSON.stringify(data));
      window.dispatchEvent(new Event("sbk-workspace-refresh"));
    }, {key,data});
    await expectRows(data);
    return data;
  }

  async function exerciseSections(original) {
    const sections = archive.locator(".archive-section");
    assert.equal(await sections.count(), 6);
    for (let i=0; i<6; i++) {
      const current = sections.nth(i);
      const hasRows = (await current.locator(".archive-row").count()) > 0;
      const content = hasRows ? current.locator(".archive-row").first() : current.locator(".help-text");
      assert.equal(await current.evaluate(e => e.open), hasRows);
      for (const open of [!hasRows, hasRows]) {
        await check(current.locator("summary"), open ? "Enter, раскрыть раздел" : "Пробел, свернуть раздел", async () => {
          assert.equal(await current.evaluate(e => e.open), open);
          if (open) await content.waitFor(); else await hidden(content);
          if (open && !hasRows) assert.equal(await content.innerText(), "В этом разделе записей нет.");
          if (!editor) assert.equal(await archive.locator("button,input").count(), 0);
          assert.deepEqual(await read(), original);
        }, press(open ? "Enter" : "Space"));
      }
    }
  }

  async function geometry() {
    for(const [width,height] of sizes) {
      await page.setViewportSize({width,height});
      await page.evaluate(async () => {await document.fonts.ready; await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));});
      const overflow = await section.evaluate(root => [root,...root.querySelectorAll("summary,.archive-row,.archive-row>div,.archive-section-actions,button")]
        .filter(el=>el.clientWidth && el.scrollWidth>el.clientWidth+2).map(el=>[el.className,el.clientWidth,el.scrollWidth]));
      assert.deepEqual(overflow,[],String(width)+" px "+JSON.stringify(overflow));
      if(width === 900 || width === 1920 && height === 1080) await capture(width+"x"+height);
    }
    await page.setViewportSize({width:900,height:600});
  }

  async function verifySelection(flags, original) {
    assert.deepEqual(await selected(), flags);
    assert.equal(await selectAll.isChecked(), flags.every(Boolean));
    const count = flags.filter(Boolean).length;
    if (count) {
      await button(section,"Восстановить выбранные ("+count+")").waitFor();
      await button(section,"Удалить выбранные").waitFor();
    } else assert.equal(await section.locator(".archive-section-actions button").count(), 0);
    assert.deepEqual(await read(), original);
  }

  async function openConfirmation(control, title, expectedMessage, original) {
    await check(control, "открыть подтверждение и сверить выбор", async () => {
      await page.getByRole("dialog", { name:title, exact:true }).waitFor();
      assert.ok((await dialog.locator(".dialog-body > p").innerText()).includes(expectedMessage));
      assert.deepEqual(await read(), original);
    });
  }

  async function cancel(title, method, original) {
    const unchanged = async () => {
      await hidden(dialog);
      assert.deepEqual(await read(), original);
      await expectRows(original);
    };
    if (method === "Escape") {
      await page.keyboard.press("Tab");
      await page.keyboard.press("Shift+Tab");
      assert.ok(await dialog.evaluate(el=>el.contains(document.activeElement)));
      await capture("confirm-900x600");
      await page.keyboard.press("Escape");
      await unchanged();
    } else {
      const label = method === "Закрыть" ? "Закрыть окно «"+title+"»" : "Отмена";
      await check(button(dialog,label), "закрыть без изменения записей", unchanged);
    }
  }

  async function restored(original, indices) {
    const records = await read();
    assert.equal(records.length, original.length);
    for (const [i,row] of records.entries()) {
      if (!indices.includes(i)) assert.deepEqual(row, original[i]);
      else {
        assert.ok(Date.parse(row.updatedAt) > Date.parse(original[i].updatedAt));
        assert.deepEqual(row, { ...original[i], archived:false, updatedAt:row.updatedAt });
      }
    }
    await expectRows(original.filter((_,i) => !indices.includes(i)));
  }

  async function edit(original) {
    await check(selectAll,"выбрать все три записи",() => verifySelection([true,true,true],original), c => c.check());
    await check(selectAll,"снять весь выбор",() => verifySelection([false,false,false],original), c => c.uncheck());
    await check(selectAll,"повторить выбор",() => verifySelection([true,true,true],original), c => c.check());
    await check(rows.nth(1).locator("input"),"исключить среднюю строку",() => verifySelection([true,false,true],original),press("Space"));
    await geometry();

    for (const method of ["Escape","Отмена","Закрыть"]) {
      await openConfirmation(button(rows.nth(1),"Удалить навсегда"),removeTitle,original[1].title,original);
      await cancel(removeTitle,method,original);
      await verifySelection([true,false,true],original);
    }
    for (const method of ["Отмена","Закрыть","Восстановить"]) {
      await openConfirmation(button(section,"Восстановить выбранные (2)"),restoreTitle,"Будет восстановлено записей: 2.",original);
      if (method !== "Восстановить") {
        await cancel(restoreTitle,method,original);
        await verifySelection([true,false,true],original);
      } else {
        await check(button(dialog,"Восстановить"),"восстановить первую и последнюю, проверить после перезагрузки",async () => {
          await hidden(dialog);
          await restored(original,[0,2]);
          await page.reload();
          await rows.first().waitFor();
          await restored(original,[0,2]);
        });
      }
    }

    for (const index of [0,1,2]) {
      await seed(3);
      const restore = button(rows.nth(index),"Восстановить");
      await restore.hover();
      await check(restore,"Enter, восстановить строку "+(index+1),async () => {
        await hidden(rows.nth(2));
        await restored(original,[index]);
      },press("Enter"));
      await seed(3);
      await openConfirmation(button(rows.nth(index),"Удалить навсегда"),removeTitle,original[index].title,original);
      await check(button(dialog,"Удалить"),"удалить только строку "+(index+1),async () => {
        await hidden(dialog);
        const remaining = original.filter((_,i)=>i!==index);
        assert.deepEqual(await read(),remaining);
        await expectRows(remaining);
      });
    }
    await seed(3);
    await check(selectAll,"выбрать все перед удалением",() => verifySelection([true,true,true],original), c=>c.check());
    await openConfirmation(button(section,"Удалить выбранные"),removeTitle,"Будет удалено записей: 3.",original);
    await check(button(dialog,"Удалить"),"проверить пустой архив и хранилище после удаления",async () => {
      await hidden(dialog);
      await expectRows([]);
      assert.deepEqual(await read(),[]);
    });
  }

  async function transferredReceipt() {
    const contracts = "sbk-tools:records:contract-experience";
    const journal = "sbk-tools:draft:contract-experience:payments-ledger-v1";
    const now = "2026-12-28T12:00:00Z";
    const records = ["Свободный", "Исходный", "Новый"].map((title, index) => ({
      id: String(index), title: title + " договор", createdAt:now, updatedAt:now, archived:true,
      payload:{documents:index===1 ? [{id:"proof", relativePath:"attachments/contract-experience/1/payment.pdf"}] : []},
    }));
    // The first allocation is now historical. The active allocation points elsewhere.
    const ledger = {savedAt:now, value:{revision:2, audit:[], operations:[{
      id:"transfer", date:"2026-12-05", amount:13000, attachmentId:"proof",
      allocations:[{contractId:"2",amount:13000}],
      history:[{date:"2026-12-15",allocations:[{contractId:"1",amount:13000}]}],
    }]}};
    await page.evaluate(({key,contracts,journal,records,ledger})=>{
      localStorage.setItem(key,"[]");
      localStorage.setItem(contracts,JSON.stringify(records));
      localStorage.setItem(journal,JSON.stringify(ledger));
      window.dispatchEvent(new Event("sbk-workspace-refresh"));
    },{key,contracts,journal,records,ledger});
    const source = archive.locator(".archive-row").filter({hasText:"Исходный договор"});
    const free = archive.locator(".archive-row").filter({hasText:"Свободный договор"});
    const readPayments = () => page.evaluate(keys => keys.map(k=>JSON.parse(localStorage.getItem(k))),[contracts,journal]);
    await page.setViewportSize(viewport);
    for (const bulk of [false,true]) {
      if (bulk) {
        await free.locator("input").check();
        await source.locator("input").check();
      }
      const control = bulk ? button(archive,"Удалить выбранные") : button(source,"Удалить навсегда");
      await openConfirmation(control,removeTitle,bulk ? "Будет удалено записей: 2." : records[1].title,[]);
      await check(button(dialog,"Удалить"),"защитить прежнее назначение платежа и весь выбор",async()=>{
        const notice = dialog.getByRole("alert").filter({hasText:"связан с журналом оплат"});
        await notice.waitFor();
        assert.doesNotMatch(await notice.innerText(), /Проверьте доступ к рабочей папке/);
        assert.equal(await page.locator('[role="alert"]').filter({hasText:"связан с журналом оплат"}).count(),1);
        assert.deepEqual(await readPayments(),[records,ledger]);
        await capture(bulk ? "transfer-bulk" : "transfer-single");
      });
      await button(dialog,"Отмена").click();
      await hidden(dialog);
    }
    await check(button(source,"Восстановить"),"вернуть исходный договор с подтверждением оплаты",async()=>{
      await hidden(source);
      await page.reload();
      await free.waitFor();
      const [saved,after] = await readPayments();
      assert.deepEqual(saved,[records[0],{...records[1],archived:false,updatedAt:saved[1].updatedAt},records[2]]);
      assert.deepEqual(after,ledger);
      await capture("transfer-restored");
    });
  }

  async function conflict() {
    const original = await seed(3);
    await openConfirmation(button(rows.nth(1),"Удалить навсегда"),removeTitle,original[1].title,original);
    const changed = structuredClone(original);
    changed[1].updatedAt = "2028-03-01T11:00:00Z";
    changed[1].title = "Изменено в другой сессии";
    await page.evaluate(({key,changed})=>localStorage.setItem(key,JSON.stringify(changed)),{key,changed});
    for (const label of ["Удалить","Повторить"]) {
      await check(button(dialog,label),"отклонить удаление изменённой записи",async () => {
        await dialog.getByRole("alert").filter({hasText:"Состав или состояние записей изменилось"}).waitFor();
        await button(dialog,"Повторить").waitFor();
        assert.deepEqual(await read(),changed);
      });
    }
    await check(button(dialog,"Отмена"),"закрыть конфликт без перезаписи",async () => {
      await hidden(dialog);
      assert.deepEqual(await read(),changed);
    });
    await check(button(archive,"Повторить загрузку"),"увидеть новую версию записи",async () => {
      await hidden(archive.getByRole("alert"));
      await expectRows(changed);
      assert.deepEqual(await read(),changed);
    });
  }

  async function viewer(original) {
    await archive.getByText("Режим просмотра",{exact:true}).waitFor();
    await geometry();
    for (const index of [0,1,2]) {
      await rows.nth(index).locator("strong").dblclick();
      await page.keyboard.press("Delete");
      assert.equal(await archive.locator("button,input").count(),0);
      assert.equal(await dialog.count(),0);
      assert.deepEqual(await read(),original);
    }
    await page.reload();
    await expectRows(original);
    assert.equal(await archive.locator("button,input").count(),0);
    assert.deepEqual(await read(),original);
  }

  async function retryRead() {
    const before = await read();
    await page.evaluate(k => {
      localStorage.setItem(k,"invalid JSON");
      window.dispatchEvent(new Event("sbk-workspace-refresh"));
    },key);
    await archive.getByRole("alert").filter({hasText:"Не удалось обновить архив"}).waitFor();
    assert.equal(await archive.locator(".archive-empty").count(),0);
    assert.equal(await section.locator("button:enabled,input:enabled").count(),0);
    assert.equal(await page.evaluate(k=>localStorage.getItem(k),key),"invalid JSON");
    await page.evaluate(({key,before})=>localStorage.setItem(key,JSON.stringify(before)),{key,before});
    await check(button(archive,"Повторить загрузку"),"повторить чтение после ошибки хранилища",async () => {
      await hidden(archive.getByRole("alert"));
      await expectRows(before);
      assert.deepEqual(await read(),before);
      assert.equal(await section.locator("input:enabled").count(), editor ? 4 : 0);
    });
  }

  try {
    await page.addInitScript(() => localStorage.setItem("sbk-tools:last-tool","archive"));
    if (!editor) await page.route(/\/src\/lib\/storage\.ts(?:\?.*)?$/, async route => {
      const response = await route.fetch();
      const body = (await response.text()).replace("editor: true,", "editor: false,");
      await route.fulfill({response,body});
    });
    await page.goto("http://127.0.0.1:1428");
    await archive.locator(".archive-empty").waitFor();
    assert.equal(await page.locator(".workspace-access-chip strong").innerText(),mode);
    const original = await seed(3);
    await exerciseSections(original);
    if (editor) {
      await edit(original);
      await conflict();
    } else await viewer(original);
    await retryRead();
    const start = Date.now();
    await seed(750);
    await rows.last().scrollIntoViewIfNeeded();
    assert.equal(await rows.last().locator("strong").innerText(),"Тест №749 «Проверка»");
    console.log("Archive",mode,"seeded 750 rows and reached last row in",Date.now()-start,"ms");
    if (editor) await transferredReceipt();
    assert.deepEqual(errors,[]);
  } finally { await page.close(); }
}

try {
  for (const editor of [false,true]) {
    try { await run(editor); }
    catch (error) {
      console.error("Archive",editor ? "editor" : "viewer",error);
      failures.push(editor ? "editor" : "viewer");
    }
  }
  assert.deepEqual(failures,[]);
  console.log("Archive UI: verified interactions",results.length);
} finally {
  emitQa("QA_VERIFIED",results);
  await browser.close();
}
