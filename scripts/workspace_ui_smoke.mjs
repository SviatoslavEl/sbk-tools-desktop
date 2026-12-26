import { collectInteractions,emitQa } from "./interaction_probe.mjs";
// Run against an isolated localhost Vite preview. Never uses the installed app's profile.
import { createRequire } from "node:module";
import { readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { strict as assert } from "node:assert";
const { chromium } = createRequire(import.meta.url)("playwright");
// Start Vite on port 1428. An optional SBK_PAYMENT_FIXTURE must contain synthetic test data only.
const dir = process.env.SBK_UI_REPORTS || "test-results/workspace";
const seed = process.env.SBK_PAYMENT_FIXTURE ? JSON.parse(readFileSync(process.env.SBK_PAYMENT_FIXTURE, "utf8")) : null;
mkdirSync(dir, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true });
const page = await browser.newPage({
  viewport: { width: 1366, height: 768 },
  locale: "ru-RU",
  timezoneId: "Europe/Moscow",
});
await collectInteractions(page);
const confirmed = [];
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (e) => {
  if (e.type() === "error") errors.push(e.text());
});
await page.clock.setFixedTime(new Date("2026-12-25T10:00:00Z"));
page.setDefaultTimeout(12000);
await page.addInitScript((seed) => {
  const store = localStorage;
  if (store.getItem("sbk-tools:last-tool")) return;
  store.setItem("sbk-tools:last-tool", "dashboard");
  if (!seed) return;
  const { records, ledger, companies } = seed;
  store.setItem("sbk-tools:records:contract-experience", JSON.stringify(records));
  for (const [key, value] of [
    ["payments-ledger-v1", ledger],
    ["company-directory-v1", companies],
  ])
    store.setItem(
      "sbk-tools:draft:contract-experience:" + key,
      JSON.stringify({ value, savedAt: new Date().toISOString() }),
    );
}, seed);
const btn = (name) => page.getByRole("button", { name, exact: true });
try {
  await page.goto("http://127.0.0.1:1428");
  await page.locator(".dashboard-module").waitFor();
  await page.evaluate(async () => {
    const { demoProcurements } = await import("/src/modules/procurement/demo.ts");
    const rows = demoProcurements().map(({ id, item }) => ({
      id,
      title: item.name,
      payload: item,
      archived: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }));
    localStorage.setItem("sbk-tools:records:procurement", JSON.stringify(rows));
  });
  await page.reload();
  await page.locator(".dashboard-module").waitFor();
  const nav = [
    "Главная",
    "Калькулятор",
    "Коммерческие предложения",
    "Центр состояния",
    "Архив",
    "Настройки",
    "О программе",
    "Контроль оплат",
    "Реестр договоров",
    "Кадры",
    "Контрагенты",
    "Закупки",
    "Сканер документов",
    "ИИ-помощник",
  ];
  const ids = [
    "dashboard",
    "calculator",
    "proposals",
    "status",
    "archive",
    "settings",
    "about",
    "payments",
    "contracts",
    "staff",
    "companies",
    "procurement",
    "scanner",
    "ai",
  ];
  const issues = [];
  const sizes = [
    [1620, 940],
    [1366, 768],
    [1280, 720],
    [1024, 650],
    [961, 679],
    [900, 600],
    [780, 560],
    [661, 540],
    [580, 520],
    [420, 560],
  ];
  async function size([width, height]) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(86);
  }
  const check = async (id, w) => {
    const res = await page.evaluate(() => {
      const each = (s) => [...document.querySelectorAll(s)].filter((el) => el.clientHeight && el.clientWidth);
      const problem = [];
      const checkBoxes = (selector) => {
        const boxes = each(selector).map((e) => e.getBoundingClientRect());
        for (let i = 0; i < boxes.length; i++) {
          let r = boxes[i];
          for (let j = i + 1; j < boxes.length; j++) {
            let q = boxes[j];
            if (
              Math.min(q.right, r.right) - Math.max(q.left, r.left) > 1 &&
              Math.min(q.bottom, r.bottom) - Math.max(q.top, r.top) > 1
            )
              problem.push("overlap " + selector + " " + i + " " + j);
          }
        }
      };
      checkBoxes(".topbar-heading,.topbar-actions > button,.home-layout-trigger");
      checkBoxes(".brand > *");
      checkBoxes(".settings-nav,.tool-nav,.brand,.sidebar-workspace");
      for (const el of each(
        ".topbar,.topbar h1,.topbar-heading,.topbar-actions,.topbar button,.sidebar,.sidebar button,.sidebar .brand,.sidebar .brand-text,.sidebar .tool-nav,.workspace,.workspace-content-layout,.tool-content,.calculator-controls,.calculator-guide,.calculator-toolbar,.calculator-layout,.proposal-toolbar,.global-search,.workspace-chat-pane,.module-stack,.status-center,.surface.working-library,.dashboard-module",
      ))
        if (el.scrollWidth > el.clientWidth + 1)
          problem.push([el.className || el.tagName, el.scrollWidth - el.clientWidth]);
      const header = document.querySelector(".topbar");
      if (header.clientHeight > 116) problem.push("header " + header.clientHeight);
      return problem;
    });
    if (res.length) {
      issues.push([id, w, res]);
      console.log("WARN", id, w, JSON.stringify(res));
    }
  };
  const snap = async (name) => {
    await page.mouse.move(1, 1);
    await page.waitForTimeout(145);
    await page.screenshot({ path: join(dir, name + ".png") });
  };
  const go = async (i) => {
    await page.locator(".sidebar").getByRole("button", { name: nav[i], exact: true }).click();
    await page.waitForTimeout(220);
    await page.locator(".topbar-heading h1").waitFor();
  };
  for (let i = 0; i < nav.length; i++) {
    await size(sizes[1]);
    await go(i);
    for (const [w, h] of sizes) {
      await size([w, h]);
      await check(ids[i], w);
      if (i === 1)
        assert.ok(
          await page.locator(".calculator-toolbar .record-switcher").evaluate((e) => e.clientHeight < 145),
          "Unexpected space above calculator at " + w,
        );
      if ([1366, 900, 580].includes(w)) await snap(ids[i] + w);
    }
    console.log(ids[i], issues.length);
  }
  // Personal dashboard layout is local to this isolated browser profile.
  await go(0);
  const customize = async () => btn("Настроить главную").click();
  const panel = page.getByRole("dialog", { name: "Настроить главную" });
  const control = (name) => panel.getByRole("switch", { name, exact: true });
  const action = (name) => panel.getByRole("button", { name, exact: true }).click();
  const layoutKey = "sbk-tools:dashboard-layout:v1";
  await customize();
  await action("Карточки блока «Контроль оплат»");
  for (const [w, h] of [...sizes, [375, 580], [320, 520]]) {
    await size([w, h]);
    await check("home-editor", w);
    const overflow = await panel
      .locator(".home-editor-list,.home-editor-row,.home-item-options,.home-editor-footer")
      .evaluateAll((elements) =>
        elements.some((el) => el.scrollWidth > el.clientWidth + 1 || el.getBoundingClientRect().right > innerWidth + 1),
      );
    assert.equal(overflow, false, "Layout editor at " + w);
    if ([900, 375].includes(w)) await snap("layout" + w);
  }
  await size(sizes[1]);
  await control("Календарь тендеров").uncheck();
  await action("Отмена");
  assert.equal(await page.locator(".dashboard-calendar").count(), 1);
  await customize();
  await snap("layout");
  const handles = panel.locator(".home-grip");
  await handles.last().dragTo(handles.first());
  assert.equal(await panel.getByRole("switch").first().getAttribute("aria-label"), "Календарь тендеров");
  await action("Сохранить");
  await page.locator(".dashboard-module > .dashboard-calendar:first-child").waitFor();
  await snap("calendar-first");
  await customize();
  await action("По умолчанию");
  await action("Переместить «Реестры» выше");
  await action("Переместить «Реестры» выше");
  for (const name of ["Рабочая очередь", "Календарь тендеров", "Хранилище и резервные копии"])
    await control(name).uncheck();
  for (const [block, options] of [
    ["Реестры", ["Сотрудники"]],
    ["Контроль оплат", ["Поступило за месяц"]],
    ["Требует внимания", ["Убыточные расчёты"]],
    ["Быстрые действия", ["Подобрать команду", "Калькулятор", "Коммерческие предложения"]],
  ]) {
    await action("Карточки блока «" + block + "»");
    for (const label of options) await panel.getByRole("checkbox", { name: label, exact: true }).click();
  }
  await action("Сохранить");
  await page.reload();
  await page.locator(".dashboard-module > .home-side:first-child").waitFor();
  assert.equal(await page.locator(".dashboard-calendar,.dashboard-task-queue,.dashboard-storage").count(), 0);
  assert.equal(await page.locator(".dashboard-stat").count(), 3);
  assert.equal(await page.locator(".dashboard-shortcut").count(), 4);
  if (seed) {
    await page.locator(".home-measure").first().waitFor();
    assert.equal(await page.locator(".home-measure").count(), 2);
  }
  await page.locator(".dashboard-shortcut.calculator").click();
  await page.locator(".calculator-session").waitFor();
  await go(0);
  for (const [w, h] of sizes) {
    await size([w, h]);
    await check("custom-home", w);
    if ([1366, 900].includes(w)) await snap("custom-home" + w);
  }
  await size(sizes[1]);
  const saved = await page.evaluate((key) => localStorage.getItem(key), layoutKey);
  await customize();
  await action("По умолчанию");
  for (const input of await panel.getByRole("switch").all()) await input.uncheck();
  assert.ok(await panel.getByRole("button", { name: "Сохранить" }).isDisabled());
  await page.keyboard.press("Escape");
  assert.equal(await page.evaluate((key) => localStorage.getItem(key), layoutKey), saved);
  await customize();
  await action("По умолчанию");
  await action("Сохранить");
  await page.reload();
  await page.locator(".dashboard-calendar").waitFor();
  assert.equal(await page.locator(".dashboard-stat").count(), 4);
  console.log("dashboard customization OK");

  await size(sizes[1]);
  await go(1);
  assert.ok(
    await page
      .locator(".calculator-mode-switch")
      .evaluate(
        (el) => el.getBoundingClientRect().y >= document.querySelector(".topbar").getBoundingClientRect().bottom - 1,
      ),
  );
  await btn("Экспертный режим").click();
  await snap("expert");
  for (const [w, h] of sizes) {
    await size([w, h]);
    await check("expert", w);
  }
  await size(sizes[1]);
  await btn("Пошаговый расчёт").click();
  for (let index of [1, 2, 3, 4, 0]) {
    const button = page.locator(".calculator-guide nav button").nth(index);
    await button.click();
    assert.equal(await button.getAttribute("aria-current"), "step");
  }
  await navStep(1);
  const rate = page.locator(".calculator-overhead input");
  await rate.fill("10");
  await rate.blur();
  await page.waitForTimeout(140);
  await snap("overhead");
  assert.equal(await rate.inputValue(), "10");
  await navStep(4);
  const chart = page.locator(".calculator-session .chart-panel");
  await chart.waitFor();
  for (const [i, name] of [
    [0, "structure"],
    [1, "scenario"],
  ]) {
    await chart.locator(".chart-tabs > button").nth(i).click();
    const [file] = await Promise.all([
      page.waitForEvent("download", { timeout: 15000 }),
      chart.getByRole("button", { name: "В PDF", exact: true }).click(),
    ]);
    const out = join(dir, name + ".pdf");
    await file.saveAs(out);
    assert.ok(readFileSync(out).subarray(0, 5).toString() === "%PDF-");
    await snap(name);
  }
  async function navStep(i) {
    const el = page.locator(".calculator-guide nav button").nth(i);
    await el.click();
    assert.equal(await el.getAttribute("aria-current"), "step");
  }
  await go(2);
  await page.getByLabel("Поиск КП", { exact: true }).fill("Тест");
  await btn("Сбросить поиск").click();
  assert.equal(await page.getByLabel("Поиск КП", { exact: true }).inputValue(), "");
  await btn("Шаблоны КП").click();
  const starterList = page.locator(".proposal-template-starter-list");
  await starterList.waitFor();
  assert.equal(await starterList.locator("article").count(), 2);
  assert.doesNotMatch(await starterList.innerText(), /Страйв|Теслател/);
  await snap("templates");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(100);
  await go(7);
  await btn("Свернуть навигацию").click();
  await snap("collapse");
  for (const [w, h] of sizes) {
    await size([w, h]);
    await check("collapse", w);
  }
  await size(sizes[1]);
  await btn("Развернуть навигацию").click();
  await go(0);
  for (const s of [".network-diagnostics-button", ".help-button", ".global-search-button"]) {
    const el = page.locator(".topbar " + s);
    await el.click();
    await page.getByRole("dialog").first().waitFor();
    if (s === ".global-search-button") {
      await page.locator(".global-search input").first().fill("Каскад");
      await page.waitForTimeout(450);
    }
    await snap(s.slice(1));
    await page.keyboard.press("Escape");
    await page.waitForFunction(
      (selector) => document.activeElement === document.querySelector(".topbar " + selector),
      s,
    );
  }
  await page.keyboard.press("Control+k");
  await page.getByRole("dialog").first().waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".topbar .workspace-chat-button").click();
  await snap("docked");
  await check("docked", 1366);
  await size([900, 600]);
  await snap("split");
  await check("split", 900);
  await page.locator(".topbar .workspace-chat-button").click();
  assert.equal(await page.locator(".topbar .workspace-chat-button").getAttribute("aria-expanded"), "false");
  await size(sizes[1]);
  // Test calculator actions and the actual editor, including re-opening a collapsed signer field.
  await go(1);
  await navStep(0);
  await btn("Проверить прибыль").click();
  const inputs = page.locator(".calc-inputs input");
  await inputs.first().fill("1100000");
  await inputs.nth(1).fill("1220000");
  await inputs.nth(1).blur();
  await page.locator(".calculator-live-summary.danger").waitFor();
  await snap("loss");
  await btn("Создать КП").click();
  await btn("Вернуться к расчёту").click();
  await btn("Рассчитать цену").click();
  await inputs.first().fill("");
  await inputs.first().blur();
  assert.ok(await btn("Создать КП").isDisabled());
  await inputs.first().fill("1000000");
  await inputs.first().blur();
  await go(2);
  {
    const tool = page.locator(".proposals-tool:visible");
    const f = (s) => tool.locator(s);
    const field = (name) => page.getByLabel(name, { exact: true });
    const step = async (n) => {
      await f(".proposal-steps button").nth(n).click();
      assert.equal(await f(".proposal-steps button").nth(n).getAttribute("aria-current"), "step");
    };
    const widths = [
      [1366, 768],
      [920, 600],
      [900, 600],
      [780, 560],
      [580, 520],
      [420, 560],
      [375, 600],
    ];
    const fit = async (stage) => {
      for (const [w, h] of widths) {
        await size([w, h]);
        const violations = await tool.evaluate((t) =>
          Array.from(
            t.querySelectorAll(
              ".proposal-list-tools,.proposal-steps,.proposal-context,.proposal-toolbar,.proposal-footer,.proposal-workarea,.proposal-party-fields,.proposal-more-fields,.proposal-line-card,.proposal-issues,.proposal-quickbrand-name,.proposal-checks,.proposal-steps button",
            ),
          )
            .filter((e) => e.clientHeight > 0 && e.scrollWidth > e.clientWidth + 2)
            .map((e) => [e.className, e.scrollWidth, e.clientWidth]),
        );
        assert.deepEqual(violations, [], stage + " " + w + ": " + JSON.stringify(violations));
        if (w === 375) await snap(stage + w);
      }
      await size([1366, 768]);
    };
    await fit("home");
    assert.deepEqual(await f(".proposal-quickbrand-name").allTextContents(), ["Сайбер Бизнес Консалтинг", "ФБК Консалтинг"]);
    assert(
      await f(".proposal-quickbrand img").evaluateAll((img) => img.every((i) => i.complete && i.naturalWidth > 0)),
    );
    console.log("SBK and FBK quick starts OK");
    await btn("КП из ИИ").click();
    await f(".working-library-content").waitFor();
    assert.match(await f(".working-library-content").innerText(), /Откройте СБК на компьютере/);
    await btn("КП из ИИ").click();
    await btn("Новое КП").click();
    await f("#proposal-title").waitFor();
    assert(!(await f(".proposal-toolbar").isVisible()));
    assert.deepEqual(
      await f(".proposal-starter-picker select option").evaluateAll((options) => options.map((option) => option.value)),
      ["", "starter-company-sbk", "starter-company-fbk"],
    );
    await fit("form");
    await f(".proposal-other-actions summary").click();
    await page.keyboard.press("Escape");
    assert(!(await f(".proposal-other-actions").evaluate((e) => e.open)));
    await f(".proposal-other-actions summary").click();
    await f(".proposal-document-id").click();
    assert(!(await f(".proposal-other-actions").evaluate((e) => e.open)));
    await f("#proposal-title").fill("Сопровождение ИТ-инфраструктуры");
    await field("Исполнитель: Полное наименование").fill("ООО «Сайбер Бизнес Консалтинг»");
    await field("Заказчик: Полное наименование").fill("ООО «Север»");
    await f(".proposal-document-party-details summary").first().click();
    await field("Исполнитель: ИНН").fill("1234567890");
    await f(".proposal-document-party-details summary").first().click();
    await f(".proposal-more-fields summary").first().click();
    await field("Адресат: ФИО").fill("Иван Петров");
    await f(".proposal-more-fields summary").first().click();
    await snap("parties");
    await btn("Далее").click();
    await field("Позиция 1: Наименование").fill("Поддержка, 1 месяц");
    await field("Позиция 1: Цена за единицу, ₽").fill("100000");
    await field("Позиция 1: Количество").fill("3");
    await field("Позиция 1: НДС").selectOption("22");
    await field("Позиция 1: Ввод цены").selectOption("net");
    await f(".proposal-line-description summary").click();
    await field("Позиция 1: Описание").fill("Тестовый пример");
    await f(".proposal-line-description summary").click();
    assert.match(await f(".proposal-footer").innerText(), /366.000,00/);
    await snap("positions");
    await fit("position");
    await btn("Добавить позицию").click();
    await btn("Удалить: Позиция 2").click();
    console.log("Party details + addressee, 3 x 100 000 plus VAT = 366 000, add/remove line OK");
    await btn("Далее").click();
    await f("#proposal-deliveryTerms").fill("3 месяца");
    await f("#proposal-paymentTerms").fill("Ежемесячно");
    await field("Подписант КП: ФИО").fill("Тестовый подписант");
    await fit("terms");
    await step(3);
    await fit("design");
    await step(4);
    await snap("check");
    await fit("check");
    await f(".proposal-issues button").filter({ hasText: "Основание полномочий" }).first().click();
    await field("Основание полномочий").waitFor();
    await page.waitForTimeout(120);
    assert.equal(await page.evaluate(() => document.activeElement.id), "proposal-signer.basis");
    await field("Основание полномочий").fill("Устав");
    await step(4);
    assert.equal(await f(".proposal-issues").count(), 0);
    await snap("ready");
    await step(0);
    const proposalNumber = await f("#proposal-number").inputValue();
    assert.ok(proposalNumber.length);
    await btn("Сохранить КП").click();
    await page.waitForTimeout(450);
    await btn("К списку").click();
    await f(".proposal-record").first().waitFor();
    await snap("saved");
    const target = await f(".proposal-record").first().evaluate(e => window.qaTarget(e));
    assert.ok(target[4].includes(proposalNumber));
    const { width, height } = page.viewportSize();
    await f(".proposal-record").first().click();
    assert.equal(await f("#proposal-number").inputValue(), proposalNumber);
    assert.equal(await f("#proposal-title").inputValue(), "Сопровождение ИТ-инфраструктуры");
    await step(1);
    assert.match(await f(".proposal-line-sum").innerText(), /366.000,00/);
    await btn("К списку").click();
    confirmed.push([...target, "saved-proposal", width, height]);
    console.log("Review jump, focus in closed details, save, reopen OK");
    await f(".proposal-quickbrand").first().click();
    await f(".proposal-document-form").waitFor();
    await snap("branded");
    await fit("brand");
    console.log("Create branded KP OK");
  }

  console.log({ errors, issues: issues.length });
  assert.deepEqual(errors, []);
  assert.deepEqual(issues, []);
} finally {
  emitQa("QA_VERIFIED",confirmed);
  await browser.close();
}
