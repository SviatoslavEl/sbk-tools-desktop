// Isolated Vite/Chromium profile. No native storage, shared folders or production data.
import { collectInteractions, emitQa } from "./interaction_probe.mjs";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const { chromium } = createRequire(import.meta.url)("playwright");
const fixture = JSON.parse(readFileSync(process.env.SBK_PAYMENT_FIXTURE, "utf8"));
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
const results = [], errors = [];
const viewport = { width: 1366, height: 768 };
const origin = "http://127.0.0.1:1428";
const layoutKey = "sbk-tools:dashboard-layout:v1";
const calendarKey = "sbk-tools:records:tender-calendar";
const compact = value => value.replace(/\s/g, "");
const hide = locator => locator.waitFor({ state: "hidden" });
const btn = (root, name) => root.getByRole("button", { name, exact: true });

async function prepare(page, editor, emptyCalendar = false) {
  await collectInteractions(page);
  page.setDefaultTimeout(7500);
  page.on("pageerror", e => errors.push(String(e)));
  await page.clock.setFixedTime(new Date("2026-12-25T10:00:00Z"));
  if (!editor) await page.route(/\/src\/lib\/storage\.ts(?:\?.*)?$/, async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace("editor: true,", "editor: false,");
    await route.fulfill({ response, body });
  });
  await page.goto(origin);
  await page.locator(".dashboard-module").waitFor();
  // Seed once, outside addInitScript: subsequent reloads must read what the UI actually saved.
  const sample = await page.evaluate(async ({ records, ledger, companies }) => {
    const { emptyProcurement } = await import("/src/modules/procurement/types.ts");
    const { emptyStaff } = await import("/src/modules/staff/types.ts");
    const { emptyTenderSchedule } = await import("/src/modules/tender-calendar/types.ts");
    const stamp = "2026-12-01T10:00:00Z";
    const row = (id, title, payload) => ({ id, title, payload, archived: false, createdAt: stamp, updatedAt: stamp });
    const bids = [24, 24, 24, 25, 25, 25, 26, 31].map((day, i) => {
      const name = "Учебная заявка 0" + (i + 1);
      return row("bid-" + i, name, { ...emptyProcurement(), name, submissionDeadline: "2026-12-" + day });
    });
    const employee = { ...emptyStaff(), fullName: "Специалист 01", status: "Работает", role: "Аналитик" };
    const date = "2026-12-25";
    const plans = Array.from({ length: 5 }, (_, i) => {
      const title = "План 0" + (i + 1);
      return row("plan-" + i, title, {
        ...emptyTenderSchedule(), procurementTitle: title, preparationStart: date, internalDeadline: date,
        submissionDeadline: date, assignments: i ? [] : [{
          id: "assignment", staffId: "employee", role: "Руководитель заявки", comment: "",
          plannedHours: 4, startDate: date, endDate: date,
        }],
      });
    });
    localStorage.setItem("sbk-tools:last-tool", "dashboard");
    for (const [module, rows] of [["contract-experience", records], ["staff", [row("employee", employee.fullName, employee)]],
      ["procurement", bids], ["tender-calendar", plans]])
      localStorage.setItem("sbk-tools:records:" + module, JSON.stringify(rows));
    for (const [key, value] of [["payments-ledger-v1", ledger], ["company-directory-v1", companies]])
      localStorage.setItem("sbk-tools:draft:contract-experience:" + key, JSON.stringify({ value, savedAt: stamp }));
    return plans[0];
  }, fixture);
  if (emptyCalendar) await page.evaluate(key => localStorage.setItem(key, "[]"), calendarKey);
  await page.reload();
  return sample;
}

async function run(editor) {
  const page = await browser.newPage({ viewport, timezoneId: "Europe/Moscow", locale: "ru-RU" });
  await prepare(page, editor);
  const mode = editor ? "Режим редактора" : "Режим просмотра";
  const el = selector => page.locator(selector);
  const home = el(".dashboard-module");
  const read = key => page.evaluate(k => JSON.parse(localStorage.getItem(k)), key);
  const snapshot = () => page.evaluate(() => ["records:contract-experience", "records:procurement", "records:staff",
    "draft:contract-experience:payments-ledger-v1", "draft:contract-experience:company-directory-v1"]
    .map(suffix => localStorage.getItem("sbk-tools:" + suffix)));
  const ready = async () => {
    await home.waitFor();
    await el(".home-filters .all strong").filter({ hasText: /^9$/ }).waitFor();
    assert.equal(await el(".workspace-access-chip strong").innerText(), mode);
    assert.equal(await el(".page-symbol").getAttribute("data-tool"), "dashboard");
    assert.deepEqual(await el(".dashboard-stat strong").allTextContents(), ["8", "1", "1", "0"]);
  };
  // Capture identity before an action can remove its target. A failed postcondition never receives credit.
  async function check(control, action, post, execute = c => c.click()) {
    const key = await control.evaluate(e => window.qaTarget(e));
    assert.equal(key[1], mode);
    console.log("Dashboard", mode, key[4].slice(0, 60), action);
    await execute(control);
    await post();
    assert.deepEqual(errors, []);
    results.push([...key, action, viewport.width, viewport.height]);
  }
  const press = key => control => control.press(key);
  const back = () => check(btn(el(".sidebar nav"), "Главная"), "возврат к сводке", ready);
  const go = async (control, tool, destination) => {
    await check(control, "переход в " + tool, async () => {
      await destination.waitFor();
      assert.equal(await el(".page-symbol").getAttribute("data-tool"), tool);
      assert.equal(await home.count(), 0);
    });
    await back();
  };
  await ready();
  await el(".home-measure.upcoming .home-none").waitFor();
  await page.evaluate(() => document.fonts.ready);
  // The minimum client is 1000x500 at 125% and 1200x600 at 150%.
  // Inspect the initial viewport, before any click can scroll a card into view.
  for (const width of [800, 830]) {
    await page.setViewportSize({ width, height: 400 });
    const cards = await el(".home-measure").evaluateAll(nodes => nodes.map(node => {
      const { left, top, right, bottom } = node.getBoundingClientRect();
      return { label: node.getAttribute("aria-label"), left, top, right, bottom };
    }));
    assert.equal(cards.length, 3);
    for (const card of cards) {
      assert.ok(card.left >= 0 && card.right <= width && card.top >= 0 && card.bottom <= 400,
        JSON.stringify({ mode, width, ...card }));
    }
  }
  await page.setViewportSize(viewport);
  const before = await snapshot();
  const originalPlans = await read(calendarKey);
  const trigger = el(".home-layout-trigger");
  const dialog = page.getByRole("dialog", { name: "Настроить главную", exact: true });
  const switchFor = id => dialog.locator("#home-show-" + id);
  const order = () => dialog.locator(".home-switch input").evaluateAll(nodes => nodes.map(n => n.id.slice(10)));
  const blocks = ["payments", "tasks", "registries", "shortcuts", "alerts", "storage", "calendar"];
  const open = () => check(trigger, "Enter, открыть настройки", async () => {
    await dialog.waitFor();
    assert.equal((await order()).length, 7);
    assert.ok(await dialog.evaluate(e => e.contains(document.activeElement)));
  }, press("Enter"));
  const flip = async control => {
    const old = await control.isChecked();
    await check(control, "Space, " + (old ? "снять" : "включить"), async () => {
      assert.equal(await control.isChecked(), !old);
    }, press("Space"));
  };
  const save = btn(dialog, "Сохранить");
  const reset = async () => check(btn(dialog, "По умолчанию"), "сбросить вид", async () => {
    assert.deepEqual(await order(), blocks);
    assert.equal(await dialog.locator(".home-switch input:checked").count(), 7);
    assert.match(await dialog.locator(".home-editor-info").innerText(), /Стандартный вид выбран/);
  });
  await open();
  assert.deepEqual(await order(), blocks);
  await flip(switchFor("calendar"));
  await check(btn(dialog, "Отмена"), "отмена без записи", async () => {
    await hide(dialog);
    await el(".dashboard-calendar").waitFor();
    assert.equal(await read(layoutKey), null);
  });
  await open();
  const close = dialog.locator(".dialog-header button.icon-button");
  await check(close, "Shift+Tab, перейти к последней команде", async () => {
    assert.ok(await save.evaluate(e => document.activeElement === e));
  }, press("Shift+Tab"));
  await check(save, "Tab, вернуться к первой команде", async () => {
    assert.ok(await close.evaluate(e => document.activeElement === e));
  }, press("Tab"));
  await check(close, "закрыть крестиком", async () => {
    await hide(dialog);
    assert.ok(await trigger.evaluate(e => document.activeElement === e));
  });
  await open();
  await flip(switchFor("storage"));
  await check(switchFor("storage"), "Esc, возврат фокуса", async () => {
    await hide(dialog);
    assert.ok(await trigger.evaluate(e => document.activeElement === e));
    assert.equal(await read(layoutKey), null);
  }, press("Escape"));
  await open();
  for (const id of blocks) await flip(switchFor(id));
  assert.ok(await save.isDisabled());
  assert.match(await dialog.locator(".home-editor-info").innerText(), /Оставьте хотя бы один блок/);
  await reset();
  for (const [id, count] of [["payments", 3], ["registries", 4], ["shortcuts", 9], ["alerts", 7]]) {
    const row = dialog.locator("[data-home-row]").filter({ has: el("#home-show-" + id) });
    const expand = row.locator(".home-item-toggle");
    const inputs = row.locator(".home-item-options input");
    await check(expand, "раскрыть карточки", async () => {
      assert.equal(await expand.getAttribute("aria-expanded"), "true");
      assert.equal(await inputs.count(), count);
    });
    for (let i = 0; i < count; i++) if (await inputs.nth(i).isChecked()) await flip(inputs.nth(i));
    assert.ok(await save.isDisabled());
    assert.match(await dialog.locator(".home-editor-info").innerText(), /Выберите хотя бы одну карточку/);
    for (let i = 0; i < count; i++) await flip(inputs.nth(i));
    assert.ok(await save.isEnabled());
    await check(expand, "свернуть карточки", async () => {
      assert.equal(await expand.getAttribute("aria-expanded"), "false");
      assert.equal(await inputs.count(), 0);
    });
  }
  assert.ok(await dialog.locator(".home-move.up").first().isDisabled());
  assert.ok(await dialog.locator(".home-move.down").last().isDisabled());
  const move = async (index, direction) => {
    const expected = await order();
    const [item] = expected.splice(index, 1);
    expected.splice(index + (direction === "up" ? -1 : 1), 0, item);
    await check(dialog.locator(".home-move." + direction).nth(index), "переместить блок", async () => {
      assert.deepEqual(await order(), expected);
    });
  };
  // Every block must move both ways, including those initially at the ends.
  for (const [index, id] of blocks.entries()) {
    const first = index === 0;
    await move(index, first ? "down" : "up");
    await move(index + (first ? 1 : -1), first ? "up" : "down");
    assert.deepEqual(await order(), blocks);
    await flip(switchFor(id));
    await flip(switchFor(id));
  }
  const drag = async (from, to) => {
    const grips = dialog.locator(".home-grip");
    const expected = await order();
    const [block] = expected.splice(from, 1);
    expected.splice(to, 0, block);
    await check(grips.nth(from), "перетащить " + block, async () => {
      await hide(dialog.locator(".home-editor-block.moving"));
      assert.deepEqual(await order(), expected);
    }, async grip => {
      await grip.scrollIntoViewIfNeeded();
      await grips.nth(to).scrollIntoViewIfNeeded();
      const start = await grip.boundingBox();
      const end = await grips.nth(to).boundingBox();
      assert.ok(start && end);
      await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
      await page.mouse.down();
      try {
        await dialog.locator(".home-editor-block.moving").waitFor();
        await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2, { steps: 6 });
        await dialog.locator('[data-home-row="' + to + '"].' + (to > from ? "after" : "before")).waitFor();
      } finally {
        await page.mouse.up();
      }
    });
  };
  await drag(1, 2);
  await drag(2, 1);
  await move(1, "up");
  await flip(switchFor("storage"));
  await check(save, "применить и перечитать после перезагрузки", async () => {
    await hide(dialog);
    const saved = await read(layoutKey);
    assert.deepEqual(saved.hidden, ["storage"]);
    assert.deepEqual(saved.order, ["tasks", "payments", ...blocks.slice(2)]);
    assert.equal(saved.items.shortcuts.length, 9);
    for (let pass = 0; pass < 2; pass++) {
      if (pass) await page.reload();
      await ready();
      assert.equal(await el(".dashboard-storage").count(), 0);
      assert.equal(await el(".dashboard-shortcut").count(), 9);
      assert.ok(await el(".dashboard-task-queue").evaluate(e =>
        Boolean(e.compareDocumentPosition(document.querySelector(".dashboard-receipts")) & Node.DOCUMENT_POSITION_FOLLOWING)));
    }
  });
  const destinations = {
    procurement: ".procurement-list", contracts: ".contracts-list", staff: ".staff-list", calculator: ".calculator-controls",
    scanner: ".scanner-layout", intelligence: ".workspace-chat-pane .iw-chat:visible, .workspace-chat-pane .iw-workspace-grid:visible", proposals: ".proposals-tool",
    counterparties: ".counterparties-tool", payments: ".pay-top",
  };
  for (const [tool, selector] of Object.entries(destinations)) {
    await go(el(".dashboard-shortcut." + tool), tool, el(selector).first());
    if (["procurement", "contracts", "staff", "calculator"].includes(tool))
      await go(el(".dashboard-stat." + tool), tool, el(selector).first());
  }
  await open();
  await reset();
  await check(save, "восстановить стандартный вид", async () => {
    await hide(dialog);
    await page.reload();
    await ready();
    assert.deepEqual(await read(layoutKey), await page.evaluate(async () =>
      (await import("/src/modules/dashboard/layout.ts")).standardLayout));
    assert.equal(await el(".dashboard-shortcut").count(), 3);
    await el(".dashboard-storage").waitFor();
  });

  for (const selector of [".dashboard-clear-summary", ".dashboard-storage"]) {
    const summary = el(selector + " > summary");
    const content = el(selector + " > " + (selector.endsWith("storage") ? ".surface-body" : "p"));
    await check(summary, "Enter, раскрыть", async () => {
      assert.ok(await summary.evaluate(e => e.parentElement.open));
      await content.waitFor();
      assert.match(await content.innerText(), selector.endsWith("storage") ? /Переносимый/ : /Убыточные расчёты/);
    }, press("Enter"));
    await check(summary, "Space, свернуть", async () => {
      assert.equal(await summary.evaluate(e => e.parentElement.open), false);
      await hide(content);
    }, press("Space"));
  }
  for (const [label, target, destination] of [
    ["Состояние резервных копий", "status", el(".status-center")],
    ["Управление резервными копиями", "settings", page.getByRole("heading", { name: "Создание и защита копий" })],
  ]) {
    await check(el(".dashboard-storage > summary"), "раскрыть команды", () => btn(home, label).waitFor());
    await go(btn(home, label), target, destination);

    // Reuse the exact node inventoried inside closed <details>. Once visible,
    // verify its caption and activate it by keyboard before crediting the command.
    const storage = el(".dashboard-storage");
    const command = await storage.locator("button").filter({ hasText: label }).elementHandle();
    assert.equal(await storage.evaluate(e => e.open), false);
    await check(command, "Enter, раскрыть и открыть «" + label + "»", async () => {
      await destination.waitFor();
      assert.equal(await el(".page-symbol").getAttribute("data-tool"), target);
      assert.equal(await home.count(), 0);
    }, async node => {
      await storage.locator("summary").press("Enter");
      assert.ok(await storage.evaluate(e => e.open));
      await btn(home, label).waitFor();
      assert.ok(await node.isVisible());
      assert.equal((await node.innerText()).trim(), label);
      await node.press("Enter");
    });
    await command.dispose();
    await back();
  }
  const task = el("button.dashboard-task");
  const taskDates = () => task.locator("time").evaluateAll(nodes => nodes.map(n => n.dateTime));
  const periods = {
    overdue: ["2026-12-15", "2026-12-24", "2026-12-24", "2026-12-24"],
    today: Array(3).fill("2026-12-25"),
    week: ["2026-12-26", "2026-12-31"],
  };
  const allDates = Object.values(periods).flat();
  for (const [period, dates] of Object.entries({ ...periods, all: allDates })) {
    const control = el(".home-filters button." + period);
    await check(control, "Enter, отбор по сроку", async () => {
      assert.equal(await control.getAttribute("aria-pressed"), "true");
      assert.equal(await el(".home-filters [aria-pressed=true]").count(), 1);
      assert.equal(await control.locator("strong").innerText(), String(dates.length));
      assert.deepEqual(await taskDates(), dates.slice(0, 6));
    }, press("Enter"));
  }
  await check(el(".home-more"), "раскрыть все задачи", async () => {
    assert.deepEqual(await taskDates(), allDates);
    assert.equal(await el(".home-more").count(), 0);
  });
  const title = "Учебная заявка 08";
  await check(task.filter({ hasText: title }), "открыть последнюю закупку", async () => {
    await el(".procurement-drawer").waitFor();
    assert.equal(await el(".bid-heading h2").innerText(), title);
    assert.equal(await el(".procurement-fields").evaluate(e => e.disabled), !editor);
  });
  await check(btn(page, "Закрыть карточку закупки"), "закрыть карточку", async () => {
    await hide(el(".procurement-drawer"));
    await el(".procurement-list").waitFor();
  });
  await back();
  const paymentDetail = async control => {
    await check(control, "договор 00042, этапы и оплаты", async () => {
      await el(".pc-detail-view").waitFor();
      assert.match(await el(".pc-detail-view h2").first().innerText(), /00042/);
      assert.equal(await el(".page-symbol").getAttribute("data-tool"), "payments");
    });
    await back();
  };
  await paymentDetail(task.filter({ hasText: "00042" }));
  await paymentDetail(el(".dashboard-card").filter({ hasText: "Просроченные оплаты" }).locator("button"));
  const contract = page.getByRole("dialog", {
    name: editor ? "Карточка договора" : "Просмотр: Договор 00042", exact: true,
  });
  const ending = el(".dashboard-card").filter({ hasText: "Договоры завершаются" });
  await check(btn(ending, "00042: 22 дн."), "проверить завершение договора 00042", async () => {
    await contract.waitFor();
    assert.equal(await el(".page-symbol").getAttribute("data-tool"), "contracts");
    assert.equal(await contract.locator(":scope > header h2").innerText(), editor ? "00042" : "Договор 00042");
    if (editor) {
      const number = contract.getByLabel("Номер *", { exact: true });
      assert.equal(await number.inputValue(), "00042");
      assert.ok(await number.isEditable());
      assert.equal(await contract.getByLabel("Окончание", { exact: true }).inputValue(), "2027-01-16");
      await btn(contract, "Сохранить договор").waitFor();
    } else {
      const fields = contract.locator(".drawer-body > dl.registry-read-fields").first();
      const value = label => fields.locator("div").filter({ has: page.getByText(label, { exact: true }) }).locator("dd");
      assert.equal(await value("Номер").innerText(), "00042");
      assert.equal(await value("Окончание").innerText(), "2027-01-16");
      assert.equal(await contract.locator("fieldset.registry-editor-fields").count(), 0);
      assert.equal(await btn(contract, "Сохранить договор").count(), 0);
    }
  });
  await check(btn(contract, editor ? "Закрыть карточку договора" : "Закрыть просмотр"), "вернуться к договорам", async () => {
    await hide(contract);
    await el(".contracts-list").waitFor();
    assert.deepEqual(await snapshot(), before);
  });
  await back();
  await go(el(".home-open"), "payments", el(".pay-top"));
  const upcoming = el(".home-measure.upcoming");
  assert.equal(await upcoming.locator("strong").innerText(), "Нет расчёта");
  assert.equal(await upcoming.isDisabled(), true);
  assert.match(await upcoming.locator(".home-none").innerText(), /сроки/);
  assert.match(compact(await el(".dashboard-receipts").innerText()), /Сначаладоговоров·300000,00/);
  for (const [measure, amount] of [["turnover", "100000,00"], ["overdue", "220000,00"]]) {
    const tile = el(".home-measure." + measure);
    const detail = el(".home-payment-items");
    assert.equal(compact(await tile.locator("strong").innerText()).replace("₽", ""), amount);
    await check(tile, "сверить расшифровку", async () => {
      await detail.waitFor();
      const dlg = page.getByRole("dialog").filter({ has: detail });
      assert.ok(compact(await dlg.locator("h2").first().innerText()).includes(amount));
      assert.equal(await detail.locator("button").count(), 1);
      assert.match(await detail.innerText(), /00042/);
      assert.ok(compact(await detail.innerText()).includes(amount));
    });
    if (measure === "turnover") await paymentDetail(detail.locator("button"));
    else await check(el(".dialog-header button.icon-button"), "закрыть расшифровку", () => hide(detail));
  }

  const calendar = el(".dashboard-calendar");
  const day = date => calendar.locator('.calendar-day[aria-label^="День ' + date + '"]');
  const today = day("2026-12-25");
  const events = today.locator(".calendar-event");
  const drawer = el(".schedule-drawer");
  const tab = (name, post) => check(btn(calendar.locator(".chart-tabs"), name), "вкладка " + name, async () => {
    assert.equal(await calendar.locator(".chart-tabs .active").innerText(), name);
    await post();
  });
  const month = async (direction, expected, post) => check(btn(calendar, direction + " месяц"), "перейти на месяц", async () => {
    assert.match(await calendar.locator(".calendar-actions strong").innerText(), expected);
    await post();
  });
  await events.nth(3).waitFor();
  assert.equal(await calendar.locator(".calendar-day").count(), 42);
  assert.deepEqual(await calendar.locator(".calendar-stats strong").allTextContents(), ["5", "5", "0", "4"]);
  assert.match(await today.getAttribute("class"), /today/);
  assert.equal(await events.count(), 4);
  const more = today.locator(".more-events");
  for (const expanded of [true, false, true]) {
    await check(more, expanded ? "показать пять событий" : "свернуть до четырёх", async () => {
      assert.equal(await more.getAttribute("aria-expanded"), String(expanded));
      assert.equal(await events.count(), expanded ? 5 : 4);
      assert.equal(await events.filter({ hasText: "План 05" }).count(), expanded ? 1 : 0);
    });
  }
  const openPlan = async (control, title) => {
    if (!editor) {
      assert.ok(await control.isDisabled());
      return;
    }
    await check(control, "открыть " + title, async () => {
      await drawer.waitFor();
      assert.equal(await drawer.locator("h2").innerText(), title);
      assert.equal(await drawer.getByPlaceholder("Например, аудит информационной безопасности").inputValue(), title);
    });
    await check(btn(drawer, "Закрыть план подготовки"), "закрыть план", () => hide(drawer));
  };
  for (const index of [0, 2, 4]) await openPlan(events.nth(index), "План 0" + (index + 1));
  await month("Следующий", /январь.*2027/i, async () => {
    assert.equal(await calendar.locator(".calendar-event").count(), 0);
    assert.equal(await calendar.locator(".calendar-day:not(.outside)").count(), 31);
  });
  await month("Предыдущий", /декабрь.*2026/i, async () => {
    await events.first().waitFor();
    assert.equal(await events.count(), 5);
  });
  const rows = calendar.locator("tbody tr");
  await tab("Распределение", async () => {
    assert.equal(await rows.count(), 5);
    assert.match(await rows.first().innerText(), /Специалист 01/);
    assert.match(compact(await rows.first().innerText()), /4\/40ч/);
    assert.equal(await rows.locator("button.danger:disabled").count(), editor ? 0 : 5);
  });
  for (const index of [0, 2, 4]) await openPlan(rows.nth(index).locator("button.link-button"), "План 0" + (index + 1));
  const load = calendar.locator(".workload-row");
  const verifyLoad = async () => {
    assert.equal(await load.count(), 1);
    assert.match(await load.innerText(), /Специалист 01/);
    assert.match(compact(await load.innerText()), /4из184ч/);
  };
  await tab("Загрузка специалистов", verifyLoad);
  await month("Следующий", /январь.*2027/i, async () => {
    assert.equal(await load.count(), 0);
    assert.match(await calendar.locator(".workload-list").innerText(), /не распределена/);
  });
  await month("Предыдущий", /декабрь.*2026/i, verifyLoad);
  await tab("Календарь", () => events.first().waitFor());
  const create = btn(calendar, "Запланировать заявку");
  const emptyDay = day("2026-12-28");
  const dateFields = drawer.locator("fieldset .form-grid").first().locator("input[type=date]");
  const closePlan = () => check(btn(drawer, "Закрыть"), "закрыть без изменений", () => hide(drawer));
  if (!editor) {
    assert.equal(await create.count(), 0);
    for (const [action, execute] of [["Enter", press("Enter")], ["двойной щелчок", c => c.dblclick()]]) {
      await check(emptyDay, action + " в просмотре", async () => {
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.equal(await drawer.count(), 0);
        assert.deepEqual(await read(calendarKey), originalPlans);
      }, execute);
    }
  } else {
    await check(create, "новый план", async () => {
      await drawer.waitFor();
      assert.equal(await drawer.locator("h2").innerText(), "Новая заявка в календаре");
      assert.equal(await dateFields.nth(0).inputValue(), "");
    });
    await closePlan();
    const checkDate = async () => {
      await drawer.waitFor();
      assert.deepEqual(await dateFields.evaluateAll(nodes => nodes.map(n => n.value)), Array(3).fill("2026-12-28"));
    };
    await check(emptyDay, "двойной щелчок, даты плана", checkDate, c => c.dblclick());
    await closePlan();
    await check(emptyDay, "Enter, даты плана", checkDate, press("Enter"));
    const name = drawer.getByPlaceholder("Например, аудит информационной безопасности");
    const newTitle = "Проверка 28 декабря";
    const store = btn(drawer, "Сохранить план");
    const reject = async message => check(store, "отклонить неверные данные", async () => {
      assert.match(await drawer.locator("footer [role=alert]").innerText(), message);
      assert.deepEqual(await read(calendarKey), originalPlans);
    });
    await reject(/Укажите название/);
    const fill = (control, value) => check(control, "ввод и проверка значения", async () => {
      assert.equal(await control.inputValue(), value);
    }, c => c.fill(value));
    await fill(name, newTitle);
    await fill(dateFields.nth(2), "2026-12-29");
    await reject(/Даты должны идти в порядке/);
    assert.equal(await name.inputValue(), newTitle);
    await fill(dateFields.nth(2), "2026-12-28");
    await check(store, "сохранить, перечитать после перезагрузки", async () => {
      await drawer.locator("h2").filter({ hasText: newTitle }).waitFor();
      const saved = await read(calendarKey);
      assert.equal(saved.length, originalPlans.length + 1);
      assert.equal(saved[0].payload.procurementTitle, newTitle);
      assert.equal(saved[0].payload.submissionDeadline, "2026-12-28");
      assert.deepEqual(saved.slice(1), originalPlans);
      await page.reload();
      await ready();
      await emptyDay.locator(".calendar-event").filter({ hasText: newTitle }).waitFor();
      assert.deepEqual(await read(calendarKey), saved);
    });
    const newEvent = emptyDay.locator(".calendar-event");
    await check(newEvent, "открыть сохранённый план", async () => {
      await checkDate();
      assert.equal(await name.inputValue(), newTitle);
    });
    await fill(name, "Несохранённая правка");
    const discard = page.getByRole("dialog", { name: "Закрыть без сохранения?", exact: true });
    await check(btn(drawer, "Закрыть"), "запросить подтверждение", () => discard.waitFor());
    await check(btn(discard, "Отмена"), "сохранить ввод в форме", async () => {
      await hide(discard);
      assert.equal(await name.inputValue(), "Несохранённая правка");
    });
    await check(btn(drawer, "Закрыть"), "подтвердить намерение выйти", () => discard.waitFor());
    await check(btn(discard, "Закрыть без сохранения"), "отбросить правку", async () => {
      await hide(drawer);
      assert.match(await newEvent.innerText(), /Проверка 28 декабря/);
      assert.equal((await read(calendarKey))[0].payload.procurementTitle, newTitle);
    });
    await tab("Распределение", async () => assert.equal(await rows.count(), 6));
    const archive = btn(calendar, "Архивировать " + newTitle);
    const confirm = page.getByRole("dialog", { name: "Убрать заявку из календаря?", exact: true });
    for (const accept of [false, true]) {
      await check(archive, "проверить цель архивации", async () => {
        await confirm.waitFor();
        assert.equal(await confirm.locator(".dialog-body p").first().innerText(), newTitle);
      });
      await check(btn(confirm, accept ? "В архив" : "Отмена"), accept ? "архивировать" : "отмена архивации", async () => {
        await hide(confirm);
        if (accept) await hide(archive);
        assert.equal(await rows.count(), accept ? 5 : 6);
        const saved = await read(calendarKey);
        assert.equal(saved[0].archived, accept);
        assert.equal(saved[0].title, newTitle);
        assert.deepEqual(saved.slice(1), originalPlans);
      });
    }
  }
  assert.deepEqual(await snapshot(), before);
  assert.deepEqual((await read(calendarKey)).filter(r => !r.archived), originalPlans);
  // Repeat with the sparse fixture used by the independent control inventory.
  const bidKey = "sbk-tools:records:procurement";
  const previous = await page.evaluate(key => {
    const initial = localStorage.getItem(key);
    localStorage.setItem(key, "[]");
    return initial;
  }, bidKey);
  try {
    await page.reload();
    await el(".home-filters .all strong").filter({ hasText: /^1$/ }).waitFor();
    for (const [period, count] of [["today", 0], ["overdue", 1], ["week", 0], ["all", 1]]) {
      const control = el(".home-filters button." + period);
      await check(control, "отбор при одной задаче", async () => {
        assert.equal(await control.getAttribute("aria-pressed"), "true");
        assert.equal(await el(".home-filters button[aria-pressed=true]").count(), 1);
        assert.equal(await control.locator("strong").innerText(), String(count));
        assert.deepEqual(await taskDates(), count ? ["2026-12-15"] : []);
        if (count) {
          assert.match(await task.innerText(), /00042/);
          assert.equal(await el(".home-tasks-clear").count(), 0);
        } else {
          // The fixture still includes a payment whose acceptance date is missing.
          assert.match(await el(".home-tasks-clear").innerText(), /По доступным данным задач на этот срок нет/);
        }
      });
    }
  } finally {
    await page.evaluate(({ key, value }) => localStorage.setItem(key, value), { key: bidKey, value: previous });
  }
  await page.reload();
  await ready();
  assert.deepEqual(await snapshot(), before);
  await page.close();
}
// 3840 × 2160 at 150% in Chromium. A short tab must neither displace the
// buttons under the pointer nor leave a full off-screen month of blank space.
async function calendarToolbar(editor) {
  const large = { width: 2560, height: 1440 };
  const page = await browser.newPage({ viewport: large, deviceScaleFactor: 1.5, timezoneId: "Europe/Moscow", locale: "ru-RU" });
  try {
    const sample = await prepare(page, editor, true);
    const calendar = page.locator(".dashboard-calendar");
    const toolbar = calendar.locator(".calendar-toolbar");
    const tabs = toolbar.locator(".chart-tabs");
    const mode = editor ? "Режим редактора" : "Режим просмотра";
    const position = () => toolbar.evaluate(async bar => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const pane = bar.closest(".tool-content");
      const { top, bottom } = bar.getBoundingClientRect();
      const bounds = pane.getBoundingClientRect();
      return { top, visible: top >= bounds.top && bottom <= bounds.bottom,
        scroll: pane.scrollTop, height: pane.scrollHeight, remaining: pane.scrollHeight - pane.clientHeight - pane.scrollTop };
    });
    const checkTab = async name => {
      assert.equal(await tabs.locator(".active").innerText(), name);
      const hint = calendar.getByText(/^Чтобы назначить закупку,/);
      if (editor && name === "Календарь") {
        assert.ok(await hint.isVisible());
        assert.ok(await toolbar.evaluate(bar => bar.nextElementSibling?.classList.contains("help-text")));
      } else assert.equal(await hint.count(), 0);
    };
    await calendar.locator(".calendar-day").last().waitFor();
    await page.evaluate(() => document.fonts.ready);
    assert.equal(await page.locator(".workspace-access-chip strong").innerText(), mode);
    assert.equal(await calendar.locator(".calendar-stats strong").first().innerText(), "0");
    for (const size of [large, viewport]) {
      if (size === large) {
        await btn(tabs, "Календарь").press("End");
        await page.waitForFunction(() => {
          const pane = document.querySelector(".dashboard-calendar").closest(".tool-content");
          return pane.scrollTop > 0 && pane.scrollHeight - pane.clientHeight - pane.scrollTop <= 1;
        });
      } else {
        await page.setViewportSize(size);
        await toolbar.evaluate(bar => bar.scrollIntoView({ block: "start" }));
      }
      const start = await position();
      assert.ok(start.visible, JSON.stringify(start));
      if (size !== large) assert.ok(start.remaining > 0, "Only part of the month should be visible");
      for (const name of ["Распределение", "Загрузка специалистов", "Календарь", "Загрузка специалистов", "Распределение", "Календарь"]) {
        const control = btn(tabs, name);
        const key = await control.evaluate(e => window.qaTarget(e));
        await control.click();
        await checkTab(name);
        if (name === "Календарь") assert.equal(await calendar.locator(".calendar-day").count(), 42);
        else if (name === "Распределение") await calendar.getByText("Календарь пока пуст", { exact: true }).waitFor();
        else await calendar.getByText("В этом месяце нагрузка ещё не распределена.", { exact: true }).waitFor();
        const end = await position();
        const evidence = JSON.stringify({ mode, size, name, start, end });
        assert.ok(end.visible && Math.abs(end.top - start.top) <= 1, evidence);
        if (name === "Календарь") {
          assert.equal(end.height, start.height, evidence);
          assert.equal(await calendar.locator(".tender-calendar-module").evaluate(node => node.style.minHeight), "");
        } else assert.ok(end.remaining <= 1, evidence);
        console.log("PASS calendar toolbar", evidence);
        results.push([...key, "положение панели после смены вкладки", size.width, size.height]);
      }
    }
    // With only the calendar visible there is no scroll offset to compensate for a disappearing hint.
    await page.setViewportSize(large);
    await page.evaluate(async key => {
      const { standardLayout } = await import("/src/modules/dashboard/layout.ts");
      localStorage.setItem(key, JSON.stringify({ ...standardLayout, hidden: standardLayout.order.filter(id => id !== "calendar") }));
    }, layoutKey);
    await page.reload();
    await page.locator(".dashboard-module > .dashboard-calendar:only-child .calendar-day").last().waitFor();
    await checkTab("Календарь");
    await btn(tabs, "Календарь").focus();
    const first = await position();
    assert.equal(first.scroll, 0);
    for (const [direction, name, key] of [
      ["Tab", "Распределение", "Space"], ["Tab", "Загрузка специалистов", "Enter"],
      ["Shift+Tab", "Распределение", "Enter"], ["Shift+Tab", "Календарь", "Space"],
    ]) {
      const control = btn(tabs, name);
      await page.keyboard.press(direction);
      assert.ok(await control.evaluate(e => e === document.activeElement));
      await page.keyboard.press(key);
      await checkTab(name);
      const end = await position();
      const evidence = JSON.stringify({ mode, name, direction, key, first, end });
      assert.ok(await control.evaluate(e => e === document.activeElement), evidence);
      assert.ok(end.visible && Math.abs(end.top - first.top) <= 1 && end.scroll === 0 && end.remaining <= 1, evidence);
      results.push([...await control.evaluate(e => window.qaTarget(e)), direction + " и " + key + ", только календарь", large.width, large.height]);
      console.log("PASS calendar only, keyboard", evidence);
    }
    assert.equal(await page.evaluate(k => localStorage.getItem(k), calendarKey), "[]");

    // In both lists 32 separate assignments extend well below the monthly grid.
    const expected = await page.evaluate(({ calendarKey, layoutKey, sample }) => {
      const staffKey = "sbk-tools:records:staff";
      const [person] = JSON.parse(localStorage.getItem(staffKey));
      const staff = Array.from({ length: 32 }, (_, i) => {
        const fullName = "Специалист " + (i + 1);
        return { ...person, id: "staff-" + i, title: fullName, payload: { ...person.payload, fullName } };
      });
      const plans = staff.map(({ id }, i) => {
        const title = "План " + (i + 1);
        const assignment = { ...sample.payload.assignments[0], id: "assignment-" + i, staffId: id };
        return { ...sample, id: "plan-" + i, title, payload: { ...sample.payload, procurementTitle: title, assignments: [assignment] } };
      });
      localStorage.removeItem(layoutKey);
      localStorage.setItem(staffKey, JSON.stringify(staff));
      localStorage.setItem(calendarKey, JSON.stringify(plans));
      return JSON.stringify(plans);
    }, { calendarKey, layoutKey, sample });
    await page.reload();
    await calendar.locator(".calendar-stats strong").first().filter({ hasText: /^32$/ }).waitFor();
    assert.equal(await page.locator(".workspace-access-chip strong").innerText(), mode);
    for (const [name, rows] of [["Распределение", "tbody tr"], ["Загрузка специалистов", ".workload-row"]]) {
      await btn(tabs, name).click();
      await checkTab(name);
      assert.equal(await calendar.locator(rows).count(), 32);
      await toolbar.evaluate(bar => { bar.closest(".tool-content").scrollTop += bar.getBoundingClientRect().top - 100; });
      const start = await position();
      assert.ok(start.visible && Math.abs(start.top - 100) <= 1 && start.remaining > 0, JSON.stringify(start));
      const back = btn(tabs, "Календарь");
      await back.click();
      await checkTab("Календарь");
      assert.equal(await calendar.locator(".calendar-day").count(), 42);
      const end = await position();
      const evidence = JSON.stringify({ mode, name, start, end });
      assert.ok(end.visible && Math.abs(end.top - start.top) <= 1 && end.remaining <= 1, evidence);
      results.push([...await back.evaluate(e => window.qaTarget(e)), "возврат из " + name + ", 32 строки", large.width, large.height]);
      console.log("PASS calendar return from 32 rows", evidence);
    }
    assert.equal(await page.evaluate(k => localStorage.getItem(k), calendarKey), expected);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

// Use a clean page and a running timer for each screen. The fixed-time suite above
// must remain independent. Yekaterinburg is two hours ahead of the tender's clock.
async function deadlineTransition(editor, tool) {
  const page = await browser.newPage({ viewport, timezoneId: "Asia/Yekaterinburg", locale: "ru-RU" });
  const mode = editor ? "Режим редактора" : "Режим просмотра";
  const home = tool === "dashboard";
  const bidKey = "sbk-tools:records:procurement";
  const Moscow = "Заявка МСК", local = "Старая зона", noTime = "Без времени";
  const checklist = "Подготовить документ", nextDay = "Следующий день", sent = "Поданная заявка";
  const pick = period => page.locator(".home-filters button." + period);
  const status = page.getByLabel("Статус закупки", { exact: true });
  const list = page.locator(".procurement-overview-table tbody tr");
  const stats = page.locator(".bid-stats strong");
  const pending = [];
  try {
    await collectInteractions(page);
    page.setDefaultTimeout(7500);
    page.on("pageerror", e => errors.push(String(e)));
    if (!editor) await page.route(/\/src\/lib\/storage\.ts(?:\?.*)?$/, async route => {
      const response = await route.fetch();
      const body = (await response.text()).replace("editor: true,", "editor: false,");
      await route.fulfill({ response, body });
    });
    await page.clock.install({ time: new Date("2026-12-25T09:55:00Z") });
    await page.clock.pauseAt(new Date("2026-12-25T09:58:30Z"));
    await page.goto(origin);
    await page.locator(".dashboard-module").waitFor();
    const before = await page.evaluate(async ({ tool, bidKey, Moscow, local, noTime, checklist, nextDay, sent }) => {
      const { emptyProcurement, emptyChecklist } = await import("/src/modules/procurement/types.ts");
      const date = "2026-12-25", stamp = date + "T08:00:00Z";
      const bid = (id, name, submissionTime, timeZone, extra = {}) => ({
        id, title: name, archived: false, createdAt: stamp, updatedAt: stamp,
        payload: { ...emptyProcurement(), name, submissionDeadline: date, submissionTime, timeZone, ...extra },
      });
      const data = JSON.stringify([
        bid("msk", Moscow, "13:00", "МСК", { status: "Подготовка",
          checklist: [{ ...emptyChecklist(), text: checklist, dueDate: date }] }),
        bid("legacy", local, "15:01", "Unknown/Legacy"),
        bid("untimed", noTime, "", "МСК"),
        bid("tomorrow", nextDay, "00:00", "MSK", { submissionDeadline: "2026-12-26" }),
        bid("sent", sent, "12:00", "МСК", { status: "Подана" }),
      ]);
      localStorage.setItem(bidKey, data);
      localStorage.setItem("sbk-tools:last-tool", tool);
      return data;
    }, { tool, bidKey, Moscow, local, noTime, checklist, nextDay, sent });
    await page.reload();
    await page.clock.runFor(250);
    await (home ? pick("all").locator("strong") : stats.first()).filter({ hasText: /^5$/ }).waitFor();
    assert.equal(await page.locator(".page-symbol").getAttribute("data-tool"), tool);
    assert.equal(await page.locator(".workspace-access-chip strong").innerText(), mode);
    await page.evaluate(() => {
      window.deadlineFocusCount = 0;
      window.addEventListener("focus", () => window.deadlineFocusCount++);
    });
    const checkQueue = async (period, late) => {
      await pick("overdue").locator("strong").filter({ hasText: String(late) }).waitFor();
      assert.deepEqual(await page.locator(".home-filters strong").allTextContents(), ["5", String(late), String(4 - late), "1"]);
      const selected = page.locator(".home-filters [aria-pressed=true]");
      assert.equal(await selected.count(), 1);
      assert.ok(await selected.evaluate((e, name) => e.classList.contains(name), period));
      const expected = [
        [Moscow, late >= 1 ? "overdue" : "today"], [local, late >= 2 ? "overdue" : "today"],
        [noTime, "today"], [checklist, "today"], [nextDay, "week"],
      ].filter(([, group]) => period === "all" || group === period);
      const tasks = await page.locator(".home-tasks button.dashboard-task").evaluateAll((buttons, checklist) =>
        buttons.map(button => {
          const action = button.querySelector(".home-task-subject strong").textContent;
          const name = button.querySelector(".home-task-subject small span").textContent;
          return [action === checklist ? action : name, button.querySelector(".dashboard-task-date small").textContent];
        }), checklist);
      const labels = { today: "Сегодня", overdue: "Срок истёк", week: "Через 1 дн." };
      assert.deepEqual(tasks.sort(), expected.map(([name, group]) => [name, labels[group]]).sort());
    };
    const checkRegistry = async (filtered, late) => {
      await stats.nth(1).filter({ hasText: String(late) }).waitFor();
      assert.deepEqual(await stats.allTextContents(), ["5", String(late), String(4 - late), "1", "0"]);
      assert.equal(await status.inputValue(), filtered ? "Подготовка" : "");
      assert.equal(await list.count(), filtered ? 1 : 5);
      const row = name => list.filter({ has: page.getByText(name, { exact: true }) }).locator(".bid-col-deadline");
      assert.equal(await row(Moscow).locator("small").innerText(), late ? "срок истёк" : "сегодня");
      assert.equal(await row(Moscow).locator(late ? ".danger" : ".warning").count(), 1);
      if (!filtered) {
        assert.equal(await row(local).locator("small").innerText(), late >= 2 ? "срок истёк" : "сегодня");
        assert.equal(await row(noTime).locator("small").innerText(), "сегодня");
        assert.equal(await row(nextDay).locator("small").innerText(), "через 1 дн.");
        assert.equal(await row(sent).locator("small").count(), 0);
      }
    };
    const changeFilter = async (value, late) => {
      const control = home ? pick(value) : status;
      const key = await control.evaluate(e => window.qaTarget(e));
      assert.equal(key[0], tool);
      assert.equal(key[1], mode);
      if (home) {
        await control.press("Enter");
        await checkQueue(value, late);
      } else {
        await control.selectOption(value);
        await checkRegistry(!!value, late);
      }
      pending.push([...key, "Фильтр при переходе срока заявки", viewport.width, viewport.height]);
    };
    const advance = async (ms, time, late, period) => {
      const focused = await page.evaluate(() => window.deadlineFocusCount);
      await page.clock.fastForward(ms);
      assert.equal(await page.evaluate(() => new Date().toISOString()), "2026-12-25T" + time + "Z");
      if (home) await checkQueue(period, late);
      else await checkRegistry(true, late);
      assert.equal(await page.evaluate(() => window.deadlineFocusCount), focused);
      assert.equal(await page.evaluate(k => localStorage.getItem(k), bidKey), before);
      assert.deepEqual(errors, []);
      console.log("PASS deadline timer", mode, tool, time, "overdue", late);
    };
    await changeFilter(home ? "today" : "Подготовка", 0);
    await advance(29_750, "09:59:00.000", 0, "today");
    await advance(59_999, "09:59:59.999", 0, "today");
    await advance(1, "10:00:00.000", 1, "today");
    if (home) await changeFilter("overdue", 1);
    await advance(60_000, "10:01:00.000", 2, "overdue");
    if (home) {
      for (const period of ["today", "week", "all"]) await changeFilter(period, 2);
    } else await changeFilter("", 2);
    assert.equal(await page.evaluate(k => localStorage.getItem(k), bidKey), before);
    assert.deepEqual(errors, []);
    results.push(...pending);
    console.log("PASS deadline filters, local fallback and unchanged records", mode, tool);
  } finally {
    await page.close();
  }
}

try {
  for (const editor of [false, true]) await calendarToolbar(editor);
  for (const editor of [false, true]) await run(editor);
  for (const editor of [false, true]) {
    await deadlineTransition(editor, "dashboard");
    await deadlineTransition(editor, "procurement");
  }
  assert.deepEqual(errors, []);
  console.log("Dashboard assertions passed", results.length);
} finally {
  emitQa("QA_VERIFIED", results);
  await browser.close();
}
