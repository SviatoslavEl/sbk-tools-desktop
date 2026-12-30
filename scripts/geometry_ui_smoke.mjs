// Run in the disposable headless Chromium CI session against the localhost Vite preview.
// Only synthetic fixtures and the preview's storage adapter are used. No desktop profile.
import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { testBackupActivity } from "./geometry_backup.mjs";
import { setupRegistry, testRegistry } from "./geometry_registry.mjs";
import { collectInteractions, emitQa } from "./interaction_probe.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
const origin = "http://127.0.0.1:1428";
const dir = process.env.SBK_UI_REPORTS || process.env.SBK_PAYMENT_REPORTS || "tmp/geometry-ui";
mkdirSync(dir, { recursive: true });
const { records: [demo], companies, ledger } = JSON.parse(readFileSync(process.env.SBK_PAYMENT_FIXTURE, "utf8"));
const key = "sbk-tools:records:contract-experience";
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true });
const runs = [], verified = [];
const btn = (root, name) => root.getByRole("button", { name, exact: true });
const dialog = (root, name) => root.getByRole("dialog", { name, exact: true });
const hidden = loc => loc.waitFor({ state: "hidden" });
const digest = page => page.evaluate(k =>
  [k, "sbk-tools:records:staff", "sbk-tools:records:procurement", "sbk-tools:draft:contract-experience:company-directory-v1", "sbk-tools:draft:contract-experience:payments-ledger-v1"]
    .map(name => localStorage.getItem(name)), key);
const settle = page => page.evaluate(async () => {
  await document.fonts.ready;
  await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
});
const networkError = "QA-IO. Общая папка недоступна. Сетевой путь к хранилищу договоров не найден. " +
  "Восстановите соединение с файловым сервером и повторите сохранение. ".repeat(3);

const neighbor = {...demo, id:"adjacent", title:"Соседний договор", payload:{
  ...demo.payload, payments:undefined, number:"00089", customer:"АО «Соседняя строка»", paidAmount:0,
  amount:350000, currency:"RUB", paymentStatus:"Не оплачено", paymentActualDate:"", paymentPlannedDate:"2027-01-21",
}};

async function scenario(kind, editor, width, height, exercise) {
  const name = [kind, editor ? "editor" : "viewer", width].join("-");
  const result = { name, width, height, passed: false };
  runs.push(result);
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1,
    locale: "ru-RU", timezoneId: "Europe/Moscow" });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(7500);
  const shot = suffix => page.screenshot({path:join(dir,"geometry-" + name + "-" + suffix + ".png"), animations:"disabled"});
  try {
    await collectInteractions(page);
    await page.clock.setFixedTime(new Date("2026-12-25T10:00:00Z"));
    const form = kind === "drawer";
    if (!editor || form) await page.route(/\/src\/lib\/storage\.ts(?:\?.*)?$/, async route => {
      const response = await route.fetch();
      const original = await response.text();
      const body = form
        ? original.replace(/async function saveContractWithCompanyDirectoryAtomic\([^)]*\)\s*\{/,
          head => head + "throw new Error(" + JSON.stringify(networkError) + ");")
        : original.replace("editor: true,", "editor: false,");
      result.adapterChanged = original !== body;
      await route.fulfill({ response, body });
    });
    const record = structuredClone(demo);
    const registry = exercise === testRegistry;
    if (!form && !registry) {
      record.payload.number = "СБК-00/" + "1234567890".repeat(7) + "-К";
      record.payload.customer = "АО «Учебный заказчик по проектированию и сопровождению строительства объектов»";
    }
    if (registry) await setupRegistry(page,kind);
    else await page.addInitScript(({key, records, ledger, companies, tool}) => {
      if (location.origin !== "http://127.0.0.1:1428" || localStorage.getItem(key)) return;
      localStorage.setItem("sbk-tools:last-tool", tool);
      localStorage.setItem(key, JSON.stringify(records));
      for (const [part, value] of [["company-directory-v1", companies], ["payments-ledger-v1", ledger]]) {
        localStorage.setItem("sbk-tools:draft:contract-experience:" + part, JSON.stringify({value, savedAt:new Date().toISOString()}));
      }
    }, {key, records:form?[record]:[record,neighbor], ledger, companies, tool: form ? "contracts" : "payments"});
    await page.goto(origin);
    if (!registry) await page.locator(form ? ".registry-contracts-table tbody tr" : ".pay-top").first().waitFor();
    assert.equal(await page.locator(".workspace-access-chip strong").innerText(), editor ? "Режим редактора" : "Режим просмотра");
    if (form || !editor) assert.equal(result.adapterChanged, true, "Preview adapter did not match");
    const before = await digest(page);
    const checks = await exercise({page, result, record, shot, kind, drag:dragText, visible});
    assert.deepEqual(await digest(page), before, "The original fixture changed");
    assert.deepEqual(errors, []);
    verified.push(...checks.map(([target, action]) => [...target, action, width, height]));
    result.passed = true;
  } catch (error) {
    result.failure = error.message.slice(0, 550);
    await shot("failure").catch(() => {});
  } finally {
    console.log("QA_GEOMETRY", JSON.stringify(result));
    await context.close();
  }
}

async function dragText(field, result = {}) {
  const page = field.page();
  await field.scrollIntoViewIfNeeded();
  await settle(page);
  // Ranges supply glyph coordinates only. The actual selection must come from the mouse.
  const drag = await field.evaluate(el => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const lines = [...range.getClientRects()].filter(r => r.width > 0);
    const point = (r, x) => ({x, y:r.top+r.height/2});
    const start = point(lines[0], lines[0].left+0.7);
    const end = point(lines.at(-1), lines.at(-1).right-0.7);
    return {start, end, lines:lines.length, onTarget:[start,end].every(p => el.contains(document.elementFromPoint(p.x,p.y)))};
  });
  result.lines = drag.lines;

  assert.ok(drag.onTarget, "Text is clipped or covered");

  await page.mouse.move(drag.start.x,drag.start.y);
  await page.mouse.down();
  await page.mouse.move(drag.end.x,drag.end.y,{steps:24});
  result.selectedBeforeRelease = await page.evaluate(() => String(getSelection()).length);
  await page.mouse.up();
  await settle(page);
  const selected = await page.evaluate(() => String(getSelection()));
  result.selectedAfterRelease = selected.length;
  return selected;
}

async function copy({page, result, record, shot, kind}) {
  await btn(page, "Договоры и этапы").click();
  const button = page.locator(".pay-contract-register .pay-register-name").first();
  const field = button.locator("span").nth(kind === "number" ? 0 : 1);
  const expected = kind === "number" ? record.payload.number : record.payload.customer;
  await field.waitFor();
  assert.equal(await field.innerText(), expected);
  const target = await button.evaluate(el => window.qaTarget(el));

  // Prime the isolated clipboard with a DIFFERENT value. A stale copy must fail.
  const sink = await page.context().newPage();
  await sink.setContent('<textarea aria-label="Проверка вставки"></textarea>');
  const out = sink.locator("textarea");
  await out.fill("QA-sentinel");
  await sink.keyboard.press("ControlOrMeta+a");
  await sink.keyboard.press("ControlOrMeta+c");
  await sink.keyboard.press("Backspace");
  assert.equal(await out.inputValue(), "");
  await sink.evaluate(() => document.addEventListener("paste", e => { window.qaPasted = e.isTrusted; }));
  await page.bringToFront();
  const selected = await dragText(field,result);
  result.characters = expected.length;
  assert.ok(result.lines > 1, "The fixture must exercise wrapped text");
  result.cardOpened = await page.locator(".pc-detail-view").isVisible();
  await page.keyboard.press("ControlOrMeta+c");
  await shot("selection");
  await sink.bringToFront();
  await out.click();
  await sink.keyboard.press("ControlOrMeta+v");
  result.trustedPaste = await sink.evaluate(() => !!window.qaPasted);
  result.pastedExactly = await out.inputValue() === expected;
  assert.ok(!result.cardOpened && await button.isVisible(), "Dragging the text opened a contract");
  assert.ok(result.trustedPaste && result.pastedExactly, "Paste did not reproduce the entire original value");
  assert.equal(selected,expected);
  await page.bringToFront();
  const next = page.locator(".pay-contract-register .pay-register-name").nth(1);
  const neighborTarget = await next.evaluate(el => window.qaTarget(el));
  const nextField = next.locator("span").first();
  const expectCard = async number => {
    const title = page.locator(".pc-detail-view h2").first();
    await title.waitFor();
    assert.ok((await title.innerText()).includes("№ " + number), "Wrong contract activated");
  };
  const back = async () => {
    await btn(page,"← К списку").click();
    await button.waitFor();
  };
  const activation = kind === "number" ? "Enter" : "Space";
  assert.equal(await page.evaluate(() => String(getSelection())), expected);
  await button.press(activation);
  await expectCard(record.payload.number);
  result.keyboardActivation = activation;

  // A stage is another selectable button. Dragging must not toggle the row.
  const stage = page.locator(".pc-stages tbody .pc-pin button").first();
  const stageTarget = await stage.evaluate(el => window.qaTarget(el));
  const stageText = await stage.innerText();
  const expanded = await stage.getAttribute("aria-expanded");
  assert.equal(await dragText(stage), stageText);
  assert.equal(await stage.getAttribute("aria-expanded"), expanded);
  await stage.press(activation);
  assert.equal(await stage.getAttribute("aria-expanded"), String(expanded !== "true"));
  result.stage = true;
  await back();

  assert.equal(await dragText(field), expected);
  assert.equal(await dragText(nextField), neighbor.payload.number);
  assert.ok(await button.isVisible() && await next.isVisible());
  result.reselected = true;
  // Click exactly inside the existing selection, then outside a fresh selection.
  await nextField.click({position:{x:6,y:6}});
  await expectCard(neighbor.payload.number);
  result.clickInSelection = true;
  await back();
  assert.equal(await dragText(nextField), neighbor.payload.number);
  await field.click({position:{x:6,y:6}});
  await expectCard(record.payload.number);
  result.clickOtherRow = true;
  return [[target, "Выделить мышью и вставить через Ctrl+C и Ctrl+V, " + (kind === "number" ? "номер" : "заказчик")],
    [stageTarget, "Выделить название без раскрытия, затем изменить состояние клавишей " + activation],
    [neighborTarget, "Щёлкнуть внутри выделения и сверить номер соседнего договора в заголовке"],
    [target, "Открыть клавишей " + activation + " после выделения"],
    [target, "Перевыделить соседнюю строку, щёлкнуть внутри и вне выделения"]];
}

// Test actual hit targets, not just non-zero DOM boxes behind a sticky header or footer.
const visible = locator => locator.evaluate(el => {
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight &&
    [0.1, 0.5, 0.9].every(f => el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height * f)));
});
async function tabTo(page, control, direction = "Tab") {
  for (let n = 0; n < 120; n++) {
    if (await control.evaluate(el => document.activeElement === el)) {
      await settle(page);
      assert.ok(await visible(control), "Keyboard focus hidden or obscured");
      return n;
    }
    await page.keyboard.press(direction);
  }
  throw Error("Control cannot be reached with " + direction);
}

async function drawer({page, result, record, shot}) {
  const row = page.locator(".registry-contracts-table tbody tr").first();
  const open = row.locator(".sticky-cell button").first();
  const number = open.locator("strong");
  assert.equal(await dragText(number),record.payload.number);
  assert.ok(!await page.locator(".detail-drawer").isVisible());
  await open.press("Enter");
  result.registrySelection = true;
  const card = dialog(page, "Карточка договора");
  const owner = card.getByRole("textbox", { name:"Ответственный", exact:true });
  const save = btn(card, "Сохранить договор");
  const cancel = btn(card, "Отмена");
  await card.waitFor();
  const names = await Promise.all([owner,save,cancel].map(el => el.evaluate(v => window.qaTarget(v))));
  result.tabsToField = await tabTo(page, owner);
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("QA-geometry");
  assert.equal(await owner.inputValue(), "QA-geometry");
  result.tabsToSave = await tabTo(page, save);
  await page.keyboard.press("Enter");
  const alert = card.locator(".drawer-body > [role=alert]").first();
  await alert.waitFor();
  assert.ok((await alert.innerText()).includes(networkError.trim()), "The simulated write error was not shown");
  await settle(page);
  result.errorVisibleImmediately = await visible(alert);
  result.errorFocused = await alert.evaluate(el => document.activeElement === el);
  await shot("after-save");
  assert.ok(result.errorVisibleImmediately && result.errorFocused, "Error outside the visible area or unfocused");
  const body = card.locator(".drawer-body");
  const bounds = await body.boundingBox();
  await page.mouse.move(bounds.x + bounds.width/2, bounds.y + bounds.height/2);
  await page.mouse.wheel(0,10000);
  await page.waitForFunction(() => document.querySelector(".detail-drawer .drawer-body")?.scrollTop > 0);
  assert.ok(await visible(cancel) && await visible(save));
  await save.click();
  await settle(page);
  assert.ok(await visible(alert) && await alert.evaluate(el=>document.activeElement===el), "Repeated save error is hidden");
  result.repeatVisible = true;
  await page.waitForFunction(() => document.querySelector(".detail-drawer .drawer-body")?.scrollTop === 0);
  await settle(page);
  result.layout = await card.evaluate(el => {
    const sections = [el.querySelector("header"),el.querySelector(".drawer-body"),el.querySelector("footer")];
    const [head,body,foot] = sections.map(e=>e.getBoundingClientRect());
    return {bodyHeight:body.height,scrollHeight:sections[1].scrollHeight,headerHeight:head.height,footerHeight:foot.height,
      separate:head.bottom <= body.top+1 && body.bottom <= foot.top+1,
      overflow:Math.max(...sections.map(e=>e.scrollWidth-e.clientWidth),document.documentElement.scrollWidth-innerWidth)};
  });
  await shot("error");
  assert.ok(result.layout.bodyHeight > 0 && result.layout.scrollHeight > result.layout.bodyHeight);
  assert.ok(result.layout.separate && result.layout.overflow <= 1, "Drawer sections overlap or overflow");
  assert.ok(await visible(alert), "Cannot read the complete error after scrolling");
  assert.ok(await visible(cancel) && await visible(save) && await save.isEnabled(), "Footer actions obscured or unavailable");
  assert.equal(await owner.inputValue(), "QA-geometry");
  result.reverseTabsToCancel = await tabTo(page, cancel, "Shift+Tab");
  await page.keyboard.press("Enter");
  const discard = dialog(page, "Закрыть без сохранения?");
  await discard.waitFor();
  await page.keyboard.press("Escape");
  await hidden(discard);
  assert.equal(await owner.inputValue(), "QA-geometry");
  await cancel.click();
  await discard.waitFor();
  await btn(discard, "Закрыть без сохранения").click();
  await hidden(card);
  await open.click();
  await card.waitFor();
  assert.equal(await owner.inputValue(), record.payload.responsible);
  await page.keyboard.press("Escape");
  await hidden(card);
  result.cancelledWithoutWrite = true;
  return [[names[0],"Ввести ответственного с клавиатуры"],[names[1],"Получить ошибку тестового хранилища и проверить доступность формы"],
    [names[2],"Отменить правку с подтверждением, проверить исходное значение после повторного открытия"]];
}

try {
  for (const [w,h] of [[800,400],[1280,720],[1920,1080]]) await scenario("drawer",true,w,h,drawer);
  for (const editor of [true,false]) {
    await scenario("number",editor,1280,720,copy);
    await scenario("customer",editor,1280,720,copy);
  }
  for (const kind of ["staff","company","procurement"]) await scenario(kind,true,800,400,testRegistry);
  writeFileSync(join(dir,"geometry.json"),JSON.stringify(runs,null,2));
  emitQa("QA_VERIFIED",verified);
  assert.deepEqual(runs.filter(r => !r.passed).map(r => r.name), []);
  // Narrow window, laptop and desktop. The preview adapter only delays synthetic operations.
  for (const [w,h] of [[800,400],[1280,720],[1920,1080]]) {
    await testBackupActivity(browser,w,h);
    await testBackupActivity(browser,w,h,true);
  }
} finally {
  await browser.close();
}
