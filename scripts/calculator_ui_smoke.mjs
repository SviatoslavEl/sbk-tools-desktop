// Disposable profiles, synthetic records, preview storage only. Never invoke a native workspace.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { PDFDocument } from "pdf-lib";
import { collectInteractions, emitQa } from "./interaction_probe.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
const origin = "http://127.0.0.1:1428";
const viewport = { width: 1366, height: 768 };
const sizes = [[1366, 768], [1620, 940], [1280, 720], [1024, 650], [961, 679], [900, 600],
  [780, 560], [661, 540], [580, 520], [420, 560]];
const recordsKey = "sbk-tools:records:calculator";
const id = "qa-price";
const title = "Тест «Расчёт» № 7";
const results = [], failures = [];
const btn = (root, name) => root.getByRole("button", { name, exact: true });
const press = key => node => node.press(key);
const number = value => Number(value.replace(/[\s₽%]/gu, "").replace(",", ".").replace("−", "-"));
const hidden = control => control.waitFor({ state: "hidden" });

async function run(editor) {
  const page = await browser.newPage({ viewport, locale: "ru-RU", timezoneId: "Europe/Moscow", serviceWorkers: "block" });
  const errors = [];
  const mode = editor ? "Режим редактора" : "Режим просмотра";
  const calc = page.locator("fieldset.calculator-session");
  const button = name => btn(calc, name);
  const el = selector => calc.locator(selector);
  const nameInput = el(".calc-name input");
  const record = el(".record-switcher select");
  const save = button("Сохранить в базу");
  const input = el(".calc-inputs input");
  const cost = input.first(), parameter = input.nth(1);
  const taskType = el(".calc-inputs select");
  const chat = page.locator(".topbar .workspace-chat-button");
  const read = key => page.evaluate(k => JSON.parse(localStorage.getItem(k)), key);
  const contents = () => page.evaluate(() => Object.keys(localStorage)
    .filter(k => /^sbk-tools:(records|draft):calculator(:|$)/.test(k))
    .sort().map(k => [k, localStorage.getItem(k)]));
  const ready = async () => {
    await page.locator(".calculator-session:not(:disabled)").waitFor();
    await record.locator('option[value="qa-price"]').waitFor({ state: "attached" });
    assert.equal(await page.locator(".workspace-access-chip strong").innerText(), mode);
    assert.equal(await page.locator(".page-symbol").getAttribute("data-tool"), "calculator");
  };
  // Capture before the event: controls can change labels, disappear, or move to another module.
  const check = async (control, action, post, execute = c => c.click()) => {
    const key = await control.evaluate(e => window.qaTarget(e));
    assert.deepEqual(key.slice(0, 2), ["calculator", mode]);
    console.log("Calculator", mode, key[4].slice(0, 65), action);
    await execute(control);
    await post();
    assert.deepEqual(errors, []);
    const { width, height } = page.viewportSize();
    results.push([...key, action, width, height]);
  };
  // A non-hidden section can still be laid out at 0 × 0 after a mode switch.
  // Measure the actual fields, including those outside the current scroll position.
  const geometry = () => calc.evaluate(async root => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const fields = [".input-column", ".calculator-main", ".calc-name input", ".calc-inputs input",
      ".calc-inputs select", ".calc-inputs label:nth-child(3) input",
      root.matches(".calculator-expert") ? ".result-panel .hero-number" : ".calc-live-price strong"];
    return fields.map(selector => {
      const e = root.querySelector(selector);
      if (!e) return { selector, missing: true };
      const { x, y, width, height } = e.getBoundingClientRect();
      const css = getComputedStyle(e);
      return { selector, x, y, width, height, display: css.display, visibility: css.visibility,
        content: css.contentVisibility, container: css.containerType, hidden: e.hidden };
    });
  });
  const assertLayout = async phase => {
    const state = await geometry();
    const { width, height } = page.viewportSize();
    const collapsed = state.some(s => s.missing || s.hidden || s.width <= 0 || s.height <= 0 || s.visibility !== "visible");
    console.log("Calculator layout", mode, width, height, phase, state.map(s => [s.width, s.height]));
    if (collapsed) {
      console.error("Collapsed layout", JSON.stringify(state));
      // Only investigate after a failure. Never accept a result measured with a workaround.
      for (const style of ["container-type: normal", "display: block", "display: grid", "align-self: stretch"]) {
        const probe = await page.addStyleTag({ content: ".calculator-session .input-column {" + style + " !important}" });
        console.log("Recovery probe", style, JSON.stringify(await geometry()));
        await probe.evaluate(node => node.remove());
      }
      await page.setViewportSize({ width: width + 1, height });
      console.log("Recovery probe resize", JSON.stringify(await geometry()));
      await page.setViewportSize({ width, height });
      assert.fail("Исчезла форма расчёта при ширине " + width + " (" + phase + ")");
    }
    for (const field of state.slice(2, 6)) {
      assert.ok(field.x >= state[1].x - 1 && field.x + field.width <= state[1].x + state[1].width + 1,
        "Поле выходит за границы формы " + field.selector);
    }
    const result = state.at(-1), main = state[1];
    assert.ok(result.x >= main.x + main.width - 1 || result.x + result.width <= main.x + 1 ||
      result.y >= main.y + main.height - 1 || result.y + result.height <= main.y + 1,
      "Итог перекрывает поля расчёта");
  };
  const totals = async (price, profit) => {
    const summary = el(".calculator-live-summary > div > strong");
    await summary.first().waitFor();
    const [gross, earned] = (await summary.allTextContents()).map(number);
    assert.equal(gross, price, "Цена с НДС");
    assert.equal(earned, profit, "Прибыль");
  };
  const fill = (control, raw, post) => check(control, "ввод и пересчёт", async () => {
    const shown = await control.inputValue();
    if (raw === "") assert.equal(shown, "");
    else assert.equal(number(shown), number(raw));
    await post();
  }, async c => { await c.fill(raw); await c.blur(); });
  const choose = (control, value, post) => check(control, "выбор и проверка результата", async () => {
    if (control === record) {
      await page.waitForFunction(value => document.querySelector(".calculator-session .record-switcher select")?.value === value, value);
      await ready();
    }
    assert.equal(await control.inputValue(), String(value));
    await post();
  }, c => c.selectOption(String(value)));
  const toggle = (control, enabled, post) => check(control, "Space, пересчёт", async () => {
    assert.equal(await control.isChecked(), enabled);
    await post();
  }, press("Space"));
  const step = async index => {
    const tab = el(".calculator-guide nav button").nth(index);
    await el([".calculator-main", ".calculator-overhead", ".advanced-sections:visible", ".advanced-sections:visible", ".result-panel"][index]).waitFor();
    assert.equal(await tab.getAttribute("aria-current"), "step");
    assert.equal(await el(".calculator-guide [aria-current=step]").count(), 1);
    if (index === 2) await calc.getByLabel("Учитывать агента", { exact: true }).waitFor();
    if (index === 3) await el(".advanced-sections textarea").waitFor();
  };
  const go = index => check(el(".calculator-guide nav button").nth(index), "перейти на шаг " + (index + 1), () => step(index));
  const download = async (control, verify, execute = c => c.click()) => {
    let file;
    await check(control, "скачать и повторно открыть", async () => {
      assert.equal(await file.failure(), null);
      await verify(await readFile(await file.path()), file.suggestedFilename());
    }, async c => {
      [file] = await Promise.all([page.waitForEvent("download", { timeout: 20000 }), execute(c)]);
    });
  };
  const checkJson = (bytes, filename) => {
    assert.match(filename, /\.sbkcalc\.json$/i);
    const { data, result, version } = JSON.parse(bytes.toString("utf8"));
    assert.equal(version, 2);
    assert.equal(data.name, title);
    assert.equal(data.cost, 800);
    assert.equal(data.mode, "price-to-margin");
    assert.equal(data.proposedPrice, 1220);
    assert.equal(data.hasAgent, false);
    assert.equal(data.overheadPercent, 0);
    assert.equal(result.valid, true);
    assert.deepEqual([result.priceGross, result.priceNet, result.outputVat, result.fullCosts, result.profit, result.margin],
      [1220, 1000, 220, 800, 200, 20]);
  };

  try {
    await collectInteractions(page);
    page.setDefaultTimeout(9000);
    page.on("pageerror", e => errors.push(e.message));
    page.on("dialog", async dialog => {
      // Only replacing unsaved synthetic calculator inputs can ask for confirmation.
      if (dialog.type() === "confirm" && /^(Новый расчёт ещё не сохранён|Текущий расчёт не сохранён)/.test(dialog.message()))
        await dialog.accept();
      else {
        errors.push("Непредвиденное подтверждение " + dialog.type());
        await dialog.dismiss();
      }
    });
    await page.route("**/*", async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === "/src/lib/files.ts") {
        const response = await route.fetch();
        const body = (await response.text()).replace(/async function chooseOpenPath\([^)]*\)\s*\{/, header =>
          header + 'window.qaPickerTitle=arguments[0]; return null;');
        return route.fulfill({ response, body });
      }
      if (editor || url.pathname !== "/src/lib/storage.ts") return route.continue();
      const response = await route.fetch();
      const body = (await response.text()).replace("editor: true,", "editor: false,");
      await route.fulfill({ response, body });
    });
    await page.goto(origin);
    await page.locator(".dashboard-module").waitFor();
    await page.evaluate(async ({ key, id }) => {
      const { initialCalculatorData } = await import("/src/modules/calculator/types.ts");
      const stamp = "2026-01-01T10:00:00Z";
      const records = [400, 800, 1600].map((cost, index) => {
        const name = "Контроль " + cost;
        const payload = { ...initialCalculatorData, name, cost, expenses: [], proposedPrice: 1220 };
        return { id: index === 1 ? id : "other-" + index, title: name, payload, archived: false, createdAt: stamp, updatedAt: stamp };
      });
      localStorage.setItem(key, JSON.stringify(records));
      localStorage.setItem("sbk-tools:last-tool", "calculator");
    }, { key: recordsKey, id });
    await page.reload();
    await ready();
    const original = await read(recordsKey);
    const initial = await contents();

    // Top bar, local chat only. Do not select a model or submit a message.
    await check(chat, "раскрыть окно чата", async () => {
      await page.locator(".workspace-chat-pane:not([hidden])").waitFor({ state: "attached" });
      await page.locator(".workspace-chat-pane .iw-chat:visible, .workspace-chat-pane .iw-workspace-grid:visible").first().waitFor();
      assert.equal(await chat.getAttribute("aria-expanded"), "true");
    });
    await check(chat, "свернуть и вернуться к расчёту", async () => {
      await hidden(page.locator(".workspace-chat-pane"));
      assert.equal(await chat.getAttribute("aria-expanded"), "false");
      await ready();
    });
    await check(button("Новый"), "начать расчёт", async () => {
      await page.waitForFunction(() => document.querySelector(".calc-name input")?.value.startsWith("Расчёт "));
      assert.match(await nameInput.inputValue(), /^Расчёт /);
      assert.equal(await record.inputValue(), "");
      assert.deepEqual(await read(recordsKey), original);
    });
    for (const index of [0, 2, 1]) {
      const row = original[index];
      await choose(record, row.id, async () => {
        assert.equal(await nameInput.inputValue(), row.title);
        assert.equal(number(await cost.inputValue()), row.payload.cost);
        await totals([610, 1220, 2440][index], [100, 200, 400][index]);
      });
    }
    for (const [width, height] of sizes) {
      if (page.viewportSize().width !== width) await page.setViewportSize({ width, height });
      await assertLayout("до переключения");
      await check(button("Экспертный режим"), "все разделы", async () => {
        assert.equal(await button("Экспертный режим").getAttribute("aria-pressed"), "true");
        await assertLayout("экспертный");
        assert.equal(await el(".calculator-guide").count(), 0);
        assert.equal(await el(".advanced-card:visible").count(), 3);
        assert.equal(number(await el(".result-panel .hero-number").innerText()), 1220);
      });
      await check(button("Пошаговый расчёт"), "вернуться к параметрам", async () => {
        await el(".calculator-guide").waitFor();
        await assertLayout("пошаговый");
        await step(0);
        assert.equal(await button("Пошаговый расчёт").getAttribute("aria-pressed"), "true");
        assert.equal(number(await cost.inputValue()), 800);
        assert.equal(number(await parameter.inputValue()), 20);
        await totals(1220, 200);
      });
    }
    await page.setViewportSize(viewport);
    await assertLayout("исходный размер");

    await check(nameInput, "переименовать без изменения цены", async () => {
      assert.equal(await nameInput.inputValue(), title);
      await totals(1220, 200);
    }, c => c.fill(title));
    await fill(cost, "", async () => {
      await el(".calc-inputs .field-error").filter({ hasText: "Введите число" }).waitFor();
      await el(".calculator-step-actions button.primary:disabled").waitFor();
      assert.ok(await button("Создать КП").isDisabled());
      assert.ok(await save.isDisabled());
    });
    await fill(cost, "1 200,00", async () => {
      await hidden(el(".calc-inputs .field-error"));
      await totals(1830, 300);
      assert.ok(await button("Создать КП").isEnabled());
    });

    const taxes = el(".calculator-tax");
    const tax = taxes.locator("select");
    const deduction = taxes.locator("input[type=checkbox]");
    await check(taxes.locator("summary"), "раскрыть налоги", async () => {
      await tax.first().waitFor();
      assert.equal(await tax.count(), 4);
      assert.ok(await deduction.isDisabled());
    }, press("Enter"));
    await choose(tax.nth(3), "vat-payer", async () => {
      assert.ok(await deduction.isEnabled());
      await totals(1830, 300);
    });
    await choose(tax.nth(2), 20, () => totals(2196, 360));
    await choose(tax.nth(1), "with-vat", () => totals(1830, 300));
    await toggle(deduction, true, () => totals(1525, 250));
    for (const [vat, gross] of [[0, 1250], [5, 1312.5], [7, 1337.5], [10, 1375], [11, 1387.5], [20, 1500], [22, 1525]])
      await choose(tax.first(), vat, () => totals(gross, 250));
    await toggle(deduction, false, () => totals(1830, 300));
    await choose(tax.nth(3), "no-vat", async () => {
      assert.ok(await deduction.isDisabled());
      await totals(1830, 300);
    });
    await check(taxes.locator("summary"), "свернуть налоги", () => hidden(tax.first()), press("Space"));
    await fill(cost, "800.00", () => totals(1220, 200));
    await choose(taskType, "markup", () => totals(1171.2, 160));
    await fill(parameter, "25", () => totals(1220, 200));
    await choose(taskType, "margin", () => totals(1301.34, 266.67));
    await fill(parameter, "20", () => totals(1220, 200));

    const task = async (label, expected) => check(button(label), "сменить метод расчёта", async () => {
      assert.equal(await button(label).getAttribute("aria-pressed"), "true");
      assert.equal(await taskType.inputValue(), expected);
      await totals(1220, 200);
    });
    await task("Проверить прибыль", "with-vat");
    await task("Рассчитать цену", "margin");
    await task("Проверить прибыль", "with-vat");
    await fill(parameter, "610", () => totals(610, -300));
    const loss = page.getByRole("dialog", { name: "Цена ниже рассчитанных затрат" });
    await check(button("Создать КП"), "предупреждение об убытке", async () => {
      await loss.waitFor();
      assert.match(await loss.innerText(), /убыток/);
      assert.equal(await read("sbk-tools:records:commercial-proposals"), null);
    });
    await check(btn(loss, "Вернуться к расчёту"), "отмена без создания КП", async () => {
      await hidden(loss);
      await totals(610, -300);
      assert.equal(await read("sbk-tools:records:commercial-proposals"), null);
    });
    await fill(parameter, "1 220,00", () => totals(1220, 200));

    await check(button("Далее"), "открыть расходы", () => step(1));
    const overhead = el(".calculator-overhead input");
    await fill(overhead, "20", () => totals(1220, 160));
    await fill(overhead, "0", () => totals(1220, 200));
    const add = el(".calculator-overhead select");
    await check(add, "добавить комиссию площадки", async () => {
      const row = el(".expense-table tbody tr");
      await row.waitFor();
      assert.equal(await row.count(), 1);
      assert.equal(await row.getByLabel("Название расхода").inputValue(), "Комиссия площадки");
      await totals(1220, 190);
    }, c => c.selectOption("platform"));
    await check(el(".expense-table button[title=Дублировать]"), "создать вторую строку", async () => {
      assert.equal(await el(".expense-table tbody tr").count(), 2);
      await totals(1220, 180);
    });
    for (const remaining of [1, 0]) {
      await check(el(".expense-table button[title=Удалить]").last(), "удалить последнюю строку", async () => {
        assert.equal(await el(".expense-table tbody tr").count(), remaining);
        await totals(1220, 200 - 10 * remaining);
      });
    }
    await go(2);
    const agent = calc.getByLabel("Учитывать агента", { exact: true });
    await toggle(agent, true, () => totals(1220, 150));
    await toggle(agent, false, () => totals(1220, 200));
    await go(3);
    const notes = el(".advanced-sections textarea");
    await check(notes, "сохранить многострочный комментарий в форме", async () => {
      assert.equal(await notes.inputValue(), "Контроль\nВторая строка");
      await totals(1220, 200);
    }, c => c.fill("Контроль\nВторая строка"));
    await check(button("Получить итог"), "сверить итоговую карточку", async () => {
      await step(4);
      assert.equal(number(await el(".result-panel .hero-number").innerText()), 1220);
      assert.deepEqual((await el(".result-panel .surface-body > .metric-grid strong").allTextContents()).map(number),
        [200, 20, 1000, 800]);
    });
    await check(button("Назад"), "вернуться к комментарию", async () => {
      await step(3);
      assert.equal(await notes.inputValue(), "Контроль\nВторая строка");
    });
    await go(0);
    assert.equal(await nameInput.inputValue(), title);
    await go(1);
    assert.equal(number(await overhead.inputValue()), 0);
    await go(4);
    await download(button("Экспортировать результат"), checkJson);

    // Check the exact command inventoried inside the initially closed menu.
    const menu = el(".calculator-record-actions");
    const beforeCancel = await contents();
    await menu.locator("summary").press("Enter");
    await check(btn(menu,"Импорт"), "отмена выбора JSON сохраняет введённый расчёт", async () => {
      await page.waitForFunction(() => window.qaPickerTitle === "Импорт расчёта");
      await ready();
      assert.equal(await menu.evaluate(e => e.open), false);
      assert.equal(await nameInput.inputValue(), title);
      assert.equal(number(await el(".result-panel .hero-number").innerText()), 1220);
      assert.deepEqual(await contents(), beforeCancel);
    });
    const exportNode = await menu.locator("button").filter({ hasText: /^Экспорт$/ }).elementHandle();
    assert.equal(await menu.evaluate(e => e.open), false);
    await download(exportNode, checkJson, async c => {
      await menu.locator("summary").press("Enter");
      assert.ok(await c.isVisible());
      assert.equal((await c.innerText()).trim(), "Экспорт");
      await c.press("Enter");
    });
    await exportNode.dispose();
    assert.equal(await menu.evaluate(e => e.open), false);

    const graph = el(".chart-panel");
    for (const [label, expectedFile] of [["Цена и прибыль", "Цена-и-прибыль"], ["Структура", "Структура"]]) {
      await check(btn(graph, label), "сменить график", async () => {
        assert.equal(await graph.locator(".chart-tabs > button.active").innerText(), label);
        if (label === "Структура") {
          await graph.locator(".stacked-bar").waitFor();
          assert.match(await graph.locator(".chart-legend").innerText(), /Себестоимость: 800/);
        } else {
          const points = graph.locator(".line-chart circle");
          assert.equal(await points.count(), 9);
          assert.match(await points.nth(4).locator("title").textContent(), /прибыль 200/);
        }
      });
      await download(btn(graph, "В PDF"), async (bytes, filename) => {
        assert.equal(filename, "Калькулятор-" + expectedFile + ".pdf");
        const pdf = await PDFDocument.load(bytes);
        assert.equal(pdf.getTitle(), "Калькулятор");
        assert.ok(pdf.getPageCount() >= 1);
        assert.ok(pdf.getPage(0).getWidth() > pdf.getPage(0).getHeight());
      });
    }

    assert.deepEqual(await read(recordsKey), original);
    if (!editor) {
      // A genuine disabled control ignores pointer activation. Check the
      // resulting lack of mutations and do not fabricate a trusted event.
      await check(save, "проверить запрет записи", async () => {
        assert.equal(await save.getAttribute("aria-disabled"), "true");
        assert.ok(await save.isDisabled());
        assert.deepEqual(await contents(), initial);
      }, async c => {
        assert.ok(await c.isDisabled());
        await c.scrollIntoViewIfNeeded();
        const box = await c.boundingBox();
        assert.ok(box);
        const x = box.x + box.width / 2, y = box.y + box.height / 2;
        assert.ok(await c.evaluate((e, [x, y]) => e.contains(document.elementFromPoint(x, y)), [x, y]));
        await page.mouse.dblclick(x, y);
      });
    } else {
      await check(save, "сохранить и повторно открыть", async () => {
        await page.waitForFunction(([key, title]) => JSON.parse(localStorage.getItem(key))[1].title === title, [recordsKey, title]);
        await ready();
        const saved = await read(recordsKey);
        assert.equal(saved.length, original.length);
        assert.deepEqual([saved[0], saved[2]], [original[0], original[2]]);
        assert.equal(saved[1].id, id);
        assert.equal(saved[1].payload.notes, "Контроль\nВторая строка");
        assert.equal(saved[1].payload.proposedPrice, 1220);
        assert.equal(await read("sbk-tools:draft:calculator:" + id), null);
        await page.reload();
        await ready();
        await record.selectOption(id);
        await page.waitForFunction(title => document.querySelector(".calc-name input")?.value === title, title);
        assert.ok(await save.isDisabled());
        await totals(1220, 200);
        assert.deepEqual(await read(recordsKey), saved);
      });
    }
    await check(button("Создать КП"), "передать проверенную цену в КП", async () => {
      const proposal = page.locator(".proposals-tool:visible");
      await proposal.locator("#proposal-title").waitFor();
      assert.equal(await proposal.locator("#proposal-title").inputValue(), title);
      const totals = (await proposal.locator(".proposal-footer").innerText()).replace(/\s/g, "");
      assert.match(totals, /Итого:1220,00/);
      assert.match(totals, /Безналога:1000,00/);
      assert.match(totals, /НДС:220,00/);
      assert.equal(await page.locator(".page-symbol").getAttribute("data-tool"), "proposals");
      if (!editor) assert.deepEqual(await contents(), initial);
    });
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}

try {
  for (const editor of [false, true]) {
    try { await run(editor); }
    catch (error) {
      failures.push(error);
      console.error("Calculator failed", editor ? "editor" : "viewer", error);
    }
  }
  if (failures.length) throw new AggregateError(failures, "Calculator scenarios failed");
  console.log("Calculator assertions passed", results.length);
} finally {
  emitQa("QA_VERIFIED", results);
  await browser.close();
}
