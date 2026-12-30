// Run against an isolated localhost Vite preview. Never uses the installed app's profile.
import { collectInteractions, emitQa } from "./interaction_probe.mjs";
import { createRequire } from "node:module";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { strict as assert } from "node:assert";
import { PDFDocument } from "pdf-lib";

const { chromium } = createRequire(import.meta.url)("playwright");
const dir = process.env.SBK_PAYMENT_REPORTS;
const seed = JSON.parse(readFileSync(process.env.SBK_PAYMENT_FIXTURE, "utf8"));
mkdirSync(dir, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true });
const results = [], errors = [];
const compact = value => value.replace(/\s/g, "");
const hide = target => target.waitFor({ state: "hidden" });
const select = value => control => control.selectOption(value);

async function run(editor) {
  const mode = editor ? "Режим редактора" : "Режим просмотра";
  const page = await browser.newPage({
    viewport: { width: 1366, height: 768 },
    locale: "ru-RU",
    timezoneId: "Europe/Moscow",
  });
  await collectInteractions(page);
  page.on("pageerror", e => errors.push(String(e)));
  page.on("console", e => {
    if (e.type() === "error") errors.push(e.text());
  });
  await page.clock.setFixedTime(new Date("2026-12-25T10:00:00Z"));
  page.setDefaultTimeout(7500);
  // Only the Vite storage adapter is varied. No desktop credentials are involved.
  if (!editor) await page.route(/\/src\/lib\/storage\.ts(?:\?.*)?$/, async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace("editor: true,", "editor: false,");
    await route.fulfill({ response, body });
  });
  await page.addInitScript(({ records, ledger, companies }) => {
    const store = localStorage;
    if (store.getItem("sbk-tools:last-tool")) return;
    store.setItem("sbk-tools:last-tool", "payments");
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
  const el = selector => page.locator(selector);
  const btn = name => page.getByRole("button", { name, exact: true });
  const d = page.getByRole("dialog");
  const fields = () => el(".pay-filters input");
  const filename = name => join(dir, (editor ? "" : "viewer-") + name + ".png");
  const shot = async name => {
    await page.mouse.move(1, 1);
    await page.waitForTimeout(200);
    const dims = await el(".pay-root").evaluate(e => [
      e.clientWidth, e.scrollWidth, e.getBoundingClientRect().bottom,
      e.closest(".tool-content")?.scrollWidth, e.closest(".tool-content")?.clientWidth,
    ]);
    console.log(name, dims);
    await page.screenshot({ path: filename(name) });
    assert.ok(dims[0] + 1 >= dims[1] && (dims[3] == null || dims[3] <= dims[4] + 1), "Горизонтальный выход " + name);
  };
  const digest = () => page.evaluate(() =>
    ["sbk-tools:records:contract-experience", "sbk-tools:draft:contract-experience:payments-ledger-v1"].map(k =>
      localStorage.getItem(k),
    ),
  );
  // Read the original identity and viewport before a click replaces its own button.
  // Never publish the action as verified until its postcondition has succeeded.
  async function check(control, action, post, execute = target => target.click()) {
    const key = await control.evaluate(e => window.qaTarget(e));
    const { width, height } = page.viewportSize();
    assert.equal(key[0], "payments");
    assert.equal(key[1], mode);
    console.log("Payments", mode, key[4].slice(0, 60), action);
    await execute(control);
    await post();
    assert.deepEqual(errors, []);
    results.push([...key, action, width, height]);
  }
  const pressed = async (control, value = true) => assert.equal(await control.getAttribute("aria-pressed"), String(value));
  const escape = async () => {
    await page.keyboard.press("Escape");
    await hide(d);
  };
  const tab = (label, selector, post) => check(btn(label), "открыть раздел и сверить содержимое", async () => {
    await el(selector).waitFor();
    await pressed(btn(label));
    assert.equal(await el(".pay-tabs [aria-pressed=true]").count(), 1);
    await post();
  });
  const card = el(".pc-detail-view");
  const openContract = async () => {
    await card.waitFor();
    assert.match(await card.locator("h2").innerText(), /^Договор № 00042 · АО «Пример»/);
    assert.match(compact(await card.locator(".pc-overview").innerText()), /Осталосьпоцене700000,00/);
    assert.equal(await page.getByLabel("Форма Excel").inputValue(), "contract");
  };
  const back = (selector, post) => check(btn("← К списку"), "вернуться к прежней выборке", async () => {
    await hide(card);
    await el(selector).waitFor();
    await post();
  });
  // This fixture has exactly one applicable line for each populated interval.
  async function drill(control, heading, amount, detail, execute) {
    await check(control, "расшифровка и сверка строк за выбранный интервал", async () => {
      await d.waitFor();
      assert.equal(await d.locator("h2").innerText(), heading);
      const rows = d.locator("tbody tr");
      assert.equal(await rows.count(), amount == null ? 0 : 1);
      if (amount == null) {
        assert.match(await d.innerText(), /В этом интервале нет подходящих записей/);
      } else {
        assert.match(await rows.innerText(), /00042 · АО «Пример»/);
        assert.equal(compact(await rows.locator("td.num").innerText()), amount + ",00₽");
        if (detail) assert.match(compact(await rows.innerText()), detail);
      }
      await escape();
    }, execute);
  }
  async function checkExports(before) {
    // Excel is native-only. This tests browser feedback, not creation of a Windows file.
    await check(btn("В Excel"), "браузер сообщает о необходимости настольного приложения", async () => {
      assert.match(await el(".pay-root [role=alert]").innerText(), /Выгрузка Excel доступна в настольном приложении/);
      assert.ok(await btn("В Excel").isEnabled());
      assert.equal(await el(".pay-root progress").count(), 0);
      assert.deepEqual(await digest(), before);
    });
    let download;
    await check(btn("В PDF"), "скачать и повторно прочитать PDF сводки", async () => {
      const file = await download;
      assert.equal(file.suggestedFilename(), "Контроль_оплат_сводка_2026-12-25.pdf");
      assert.equal(await file.failure(), null);
      const pdf = await PDFDocument.load(readFileSync(await file.path()));
      assert.ok(pdf.getPageCount() >= 1);
      assert.ok(pdf.getPages().every(p => p.getWidth() > 0 && p.getHeight() > 0));
      assert.match(await el(".pay-root [role=status]").filter({ hasText: "PDF сохранён" }).innerText(), /сводка_2026-12-25\.pdf/);
      assert.equal(await el(".pay-root [role=alert]").count(), 0);
      assert.deepEqual(await digest(), before);
    }, async control => {
      download = page.waitForEvent("download", { timeout: 30000 });
      await control.click();
    });
  }
  async function checkSummary(before) {
    await shot("01-summary");
    assert.match(compact(await el(".pay-metrics").innerText()), /220000,00/);
    for (const [kind, title, amount, detail] of [
      ["turnover", "Поступило за период", 100000, /Факт·поступление/],
      ["remaining", "Остаток к оплате", 700000],
      ["overdue", "Просрочено", 220000, /10дн/],
      ["upcoming", "К получению · 30 дней", null],
    ]) await drill(el(".metric." + kind), title, amount, detail);
    for (const [label, rate] of [["Выполнено", 70], ["Принято", 40], ["Оплачено", 30]]) {
      const control = el(".pay-rates button").filter({ hasText: label });
      assert.equal(await control.locator("strong").innerText(), rate + "%");
      await drill(control, label + " · охват расчёта", 1000000, new RegExp(rate + "%·база"));
    }
    const note = text => el(".pay-overline button").filter({ hasText: text });
    await drill(note("С начала договоров"), "Поступления с начала договоров", 300000, /Поступлениясверены/);
    await drill(note("Выставлено"), "Выставлено к оплате", null);
    await drill(note("Без срока"), "Не установлен срок", 480000);
    await drill(note("Договоры с замечаниями"), "Договоры с замечаниями", 1000000);
    await drill(el(".pay-leaders button"), "АО «Пример»", 220000, /Просрочено/);
    const bands = el(".pay-ages .pay-bands button");
    for (const [i, age] of ["1–7", "8–30", "31–60", "61–90", "91+"].entries()) {
      await drill(bands.nth(i), "Просрочка · " + age + " дн.", i === 1 ? 220000 : null, /10дн/);
    }
    assert.equal(await btn("+ Внести оплату").count(), Number(editor));
    assert.equal(await btn("+ Оплата").count(), Number(editor));
    if (editor) for (const [name, linked] of [["+ Внести оплату", false], ["+ Оплата", true]]) {
      await check(btn(name), "сверить назначение и остаток, отменить без записи", async () => {
        await d.waitFor();
        assert.equal(await d.locator("h2").innerText(), "Внести оплату");
        assert.equal(await d.locator("select").first().inputValue(), linked ? seed.records[0].id : "");
        assert.ok(await btn("Записать платёж").isEnabled());
        if (linked) assert.match(compact(await d.locator(".pc-caption").innerText()), /Распределено·220000,00/);
        await escape();
        assert.deepEqual(await digest(), before);
      });
    }
    await check(el(".pay-task > button").first(), "открыть договор по приоритетному действию", openContract);
    await back(".pay-top", async () => assert.equal(await el(".pay-task").count(), 1));
    await checkExports(before);
    const flow = el(".pay-flow .payviz-plot-hit");
    for (const [label, start, count] of [["Год", "01.01", 12], ["Квартал", "01.10", 7], ["Месяц", "01.12", 5]]) {
      await check(btn(label), "сверить границы и число интервалов", async () => {
        await pressed(btn(label));
        assert.ok((await el(".pay-toolbar").innerText()).includes(start + ".2026 — 31.12.2026"));
        assert.equal(await flow.count(), count);
      });
    }
    assert.match(await flow.last().getAttribute("aria-label"), /Будущий период/);
    const step = page.getByLabel("Шаг сводного графика");
    for (const [value, count] of [["months", 1], ["weeks", 5]]) {
      await check(step, "перестроить график и сверить число интервалов", async () => {
        assert.equal(await flow.count(), count);
        assert.equal(await el(".pay-overview details tbody tr").count(), count);
      }, select(value));
    }
    const plan = page.getByLabel("График платежей для сравнения");
    for (const [value, kind] of [["current", /Действующийплан/], ["initial", /Исходныйплан/]]) {
      await check(plan, "проверить источник плана в расшифровке", async () => {
        assert.equal(await plan.inputValue(), value);
        await drill(flow.nth(2), "14.12.2026 — 20.12.2026", 320000, kind);
      }, select(value));
    }
    for (const [index, [range, amount, detail]] of [
      ["01.12.2026 — 06.12.2026", null],
      ["07.12.2026 — 13.12.2026", 100000, /10\.12\.2026/],
      ["14.12.2026 — 20.12.2026", 320000, /15\.12\.2026/],
      ["21.12.2026 — 27.12.2026", null],
      ["28.12.2026 — 31.12.2026", null],
    ].entries()) await drill(flow.nth(index), range, amount, detail);
    const panel = el(".pay-plan-table");
    await check(btn("План-факт"), "пять недель, будущее отделено от ноля", async () => {
      assert.equal(await panel.locator("tbody tr").count(), 5);
      assert.equal(await panel.locator("tbody tr").last().locator("td").nth(2).innerText(), "—");
      assert.equal(compact(await panel.locator("tfoot td").last().getAttribute("title")), "-220000,00₽");
    });
    const accumulated = page.getByLabel("Накопительно");
    await check(accumulated, "сверить общую начальную дату и подписи с таблицей", async () => {
      assert.match(await flow.nth(1).getAttribute("aria-label"), /01.12.2026 — 13.12.2026/);
      assert.equal(await panel.getByRole("button").nth(1).innerText(), "13.12");
      assert.ok((await el(".pay-flow svg text").allTextContents()).includes("13.12"));
    }, c => c.check());
    await drill(panel.getByRole("button").nth(1), "01.12.2026 — 13.12.2026", 100000, /Факт·поступление/);
    await check(accumulated, "вернуть недельные границы", async () => {
      assert.match(await flow.nth(1).getAttribute("aria-label"), /07.12.2026 — 13.12.2026/);
    }, c => c.uncheck());
    await check(btn("К просрочке"), "вернуть интервалы просрочки", async () => {
      assert.equal(await bands.count(), 5);
      assert.equal(await panel.count(), 0);
    });
    await bands.nth(1).click();
    await d.waitFor();
    assert.match(await d.innerText(), /10 дн/);
    await check(d.locator("td button").first(), "перейти из расшифровки в карточку № 00042", openContract);
    await shot("02-contract");
    await back(".pay-top", async () => assert.equal(await d.count(), 0));
  }
  async function presentation(charts) {
    await check(btn("Показать руководителю"), "включить полноэкранный показ без действий записи", async () => {
      await el(".pay-meeting").waitFor();
      assert.equal(await el("#root").evaluate(e => e.inert), true);
      assert.equal(await btn("+ Внести оплату").count(), 0);
      assert.equal(await btn("+ Оплата").count(), 0);
      assert.match(await el(".pay-meeting h2").innerText(), /Контроль оплат · RUB/);
    });
    if (!charts) await shot("03-meeting");
    const confidential = page.getByLabel("Скрыть конфиденциальные данные");
    await check(confidential, "скрыть имена и номера и сверить ограниченный показ", async () => {
      assert.ok(await confidential.isChecked());
      assert.match(await el(".pay-root").innerText(), /Ограниченный показ/);
      const text = charts ? await el(".pay-root").innerHTML() : await el(".pay-root").innerText();
      assert.doesNotMatch(text, /Пример|Смирнова|Демонстрация|00042/);
    }, c => c.check());
    await shot(charts ? "17-private" : "04-hidden");
    await check(btn("Выйти из показа"), "восстановить рабочее окно и прежний раздел", async () => {
      await hide(el(".pay-meeting"));
      assert.equal(await el("#root").evaluate(e => e.inert), false);
      await pressed(btn(charts ? "Графики" : "Сводка"));
      if (charts) assert.match(await el(".payviz-plot-hit").first().getAttribute("aria-label"), /Ирина/);
      else assert.match(await el(".pay-root").innerText(), /Пример/);
    });
  }
  async function changeDate(charts) {
    await check(page.getByRole("button", { name: /^Период и фильтры/ }), "раскрыть период и отборы", async () => {
      assert.equal(await fields().count(), 3);
      assert.equal(await fields().first().inputValue(), "2026-12-25");
    });
    const checkDebt = async incomplete => {
      // The final contractual payment has no acceptance date. Its absence
      // cannot prove there is no debt as of the selected date.
      assert.match(await el(charts ? ".payviz" : ".pay-overview").innerText(), /по известным срокам/i);
      if (charts) {
        const label = await el(".payviz-plot-hit").first().getAttribute("aria-label");
        assert.match(compact(label), incomplete ? /ПросроченоНетданных/ : /Просрочено220000,00/);
      } else {
        const amount = await el(".metric.overdue strong").innerText();
        assert.match(compact(amount), incomplete ? /^Нетрасчёта$/ : /^220000,00/);
      }
    };
    await check(fields().first(), "срез в день платежа с частично известными сроками", async () => {
      await btn("На сегодня").waitFor();
      await checkDebt(true);
    }, c => c.fill("2026-12-15"));
    await check(btn("На сегодня"), "вернуть текущую дату и просрочку 220 000 ₽", async () => {
      await hide(btn("На сегодня"));
      assert.equal(await fields().first().inputValue(), "2026-12-25");
      await checkDebt(false);
    });
  }
  async function checkCharts(before) {
    const choose = page.getByLabel("Данные графика");
    const category = page.getByLabel("Группировка графика");
    const points = el(".payviz-plot-hit");
    await tab("Графики", ".payviz", async () => {
      await choose.waitFor();
      assert.equal(await points.count(), 5);
    });
    await shot("13-columns");
    await points.nth(1).focus();
    assert.match(compact(await el(".payviz-plot-hint").innerText()), /100000,00/);
    await drill(points.nth(1), "07.12.2026 — 13.12.2026", 100000, /Факт·поступление/, c => c.press("Enter"));
    const lines = el(".payviz-plot .payviz-line");
    await check(btn("Линии"), "сверить три ряда линий", async () => {
      await pressed(btn("Линии"));
      assert.equal(await lines.count(), 3);
    });
    await check(btn("Прогноз"), "отключить прогноз, оставить план и факт", async () => {
      await pressed(btn("Прогноз"), false);
      assert.equal(await lines.count(), 2);
    });
    await shot("14-lines");
    await check(btn("Области"), "перейти к областям с теми же двумя рядами", async () => {
      await pressed(btn("Области"));
      assert.equal(await lines.count(), 2);
    });
    await shot("14b-area");
    for (const [value, count] of [["months", 1], ["weeks", 5]]) {
      await check(page.getByLabel("Интервал графика"), "сверить интервалы построения", async () => {
        assert.equal(await points.count(), count);
      }, select(value));
    }
    await check(btn("Кольцо"), "построить кольцо по плану декабря", async () => {
      await pressed(btn("Кольцо"));
      assert.match(compact(await el(".payviz-ring").innerText()), /320000,00/);
    });
    await check(btn("Факт"), "сверить кольцо с фактом поступлений", async () => {
      assert.match(compact(await el(".payviz-ring").innerText()), /100000,00/);
    });
    await check(choose, "показать просрочку по срокам", async () => {
      assert.equal(await points.count(), 5);
      assert.match(compact(await points.nth(1).getAttribute("aria-label")), /220000,00/);
    }, select("aging"));
    await check(btn("Число платежей"), "заменить рубли числом платежей", async () => {
      assert.match(await points.nth(1).getAttribute("aria-label"), /1 шт/);
    });
    await page.setViewportSize({ width: 1024, height: 650 });
    await shot("15-aging");
    await check(points.nth(1), "раскрыть единственную просрочку на 10 дней", async () => {
      await d.waitFor();
      assert.match(await d.innerText(), /10 дн/);
      assert.match(compact(await d.locator("td.num").innerText()), /220000,00/);
      await escape();
    });
    await check(choose, "исключить кольцо для процентов исполнения", async () => {
      assert.ok(await btn("Кольцо").isDisabled());
    }, select("rates"));
    await check(btn("Таблица"), "сверить три процента в строке договора", async () => {
      assert.match(compact(await el(".payviz tbody").innerText()), /70%40%30%/);
      assert.ok(await btn("Кольцо").isDisabled());
    });
    await check(choose, "проверить три суммы договора в таблице", async () => {
      assert.match(compact(await el(".payviz tbody").innerText()), /300000,00.*700000,00.*220000,00/);
    }, select("money"));
    await check(btn("Полосы"), "вернуться к графику оплат и остатков", async () => {
      await pressed(btn("Полосы"));
      assert.equal(await el(".payviz tbody").count(), 0);
      assert.match(compact(await points.first().getAttribute("aria-label")), /Остаток700000,00/);
    });
    await shot("16-money");
    await check(category, "сгруппировать по ответственному", async () => {
      assert.match(await points.first().getAttribute("aria-label"), /Ирина/);
    }, select("manager"));
    await presentation(true);
    await check(category, "сгруппировать по договору", async () => {
      assert.match(await points.first().getAttribute("aria-label"), /^00042/);
    }, select("contract"));
    await check(points.first(), "сверить карточку с выбранной полосой", openContract);
    await back(".payviz", async () => assert.equal(await category.inputValue(), "contract"));
    await changeDate(true);
    await tab("Сводка", ".pay-top", async () => {
      assert.match(compact(await el(".pay-metrics").innerText()), /220000,00/);
      assert.deepEqual(await digest(), before, "Графики изменили исходные данные");
    });
    await page.setViewportSize({ width: 1366, height: 768 });
    console.log("OK — графики, суммы, типы, переходы, срез, режим показа и конфиденциальность");
  }
  const register = el(".pay-contract-register");
  const journal = () => tab("Платежи", ".pay-root .pay-table", async () => {
    assert.match(await el(".pay-root h3").innerText(), /^Платежи · \d+/);
    assert.equal(await btn("Внести оплату").count(), Number(editor));
  });
  const migration = () => check(btn("Проверка переноса"), "сверить доступ к переносу исходных сумм", async () => {
    await d.waitFor();
    assert.equal(await d.locator("h2").innerText(), "Проверка переноса");
    assert.match(await d.innerText(), /Вся база без архива/);
    assert.equal(await d.getByRole("button", { name: /^Перенести отмеченные/ }).count(), Number(editor));
  });
  const closeMigration = () => check(d.getByRole("button", { name: "Закрыть", exact: true }),
    "закрыть окно и вернуться в журнал", async () => {
      await hide(d);
      await pressed(btn("Платежи"));
    });
  const openImport = () => check(btn("Импорт XLSX / CSV"), "открыть импорт, запись пустого пакета недоступна", async () => {
    await d.waitFor();
    assert.equal(await d.locator("h2").innerText(), "Импорт поступлений");
    assert.ok(await btn("Записать операции (0)").isDisabled());
    assert.ok(await btn("Выбрать файл").isEnabled());
  });
  async function checkViews(before) {
    await check(btn("Просрочено"), "оставить договор с истёкшим сроком", async () => {
      await pressed(btn("Просрочено"));
      assert.match(compact(await el(".metric.overdue").innerText()), /220000,00/);
    });
    await tab("Договоры и этапы", ".pay-contract-register", async () => {
      assert.equal(await register.locator("tbody tr").count(), 1);
      assert.match(compact(await register.locator("td.pay-register-overdue").innerText()), /220000,00/);
    });
    const selected = page.getByRole("checkbox", { name: "Отметить 00042" });
    await check(selected, "отметить 00042 и сверить счётчик", async () => {
      assert.ok(await selected.isChecked());
      assert.match(await el(".pay-root .pay-box .pay-heading").innerText(), /отмечено\s+1/);
    }, c => c.check());
    const excel = page.getByLabel("Форма Excel");
    await check(excel, "ограничить выгрузку одним отмеченным договором", async () => {
      assert.equal(await excel.inputValue(), "selected");
      assert.match(await el(".pay-export small").innerText(), /^1 дог\./);
      assert.ok(await btn("В Excel").isEnabled());
    }, select("selected"));
    await shot("05-register");
    const days = el(".pay-calendar button");
    await tab("Календарь", ".pay-calendar", async () => {
      assert.equal(await days.count(), 31);
      assert.match(compact(await el(".pay-root summary.pay-late").innerText()), /220000,00/);
    });
    await shot("06-calendar");
    await check(btn("Договорные сроки ⇄"), "переключить приоритет на ожидаемую дату", async () => {
      await pressed(btn("Прогноз ⇄"));
      assert.match(await el(".pay-caption").innerText(), /Ожидаемая дата имеет приоритет/);
    });
    for (const [label, count, dates] of [
      ["90 дней", 90, "25.12.2026 — 24.03.2027"],
      ["Неделя", 7, "21.12.2026 — 27.12.2026"],
    ]) await check(btn(label), "сверить границы и число календарных дней", async () => {
      await pressed(btn(label));
      assert.equal(await days.count(), count);
      assert.equal(await el(".pay-root .pay-options b").innerText(), dates);
    });
    await journal();
    await shot("07-journal");
    await migration();
    await closeMigration();
    await openImport();
    await shot("08-import");
    await escape();
    await tab("Сводка", ".pay-top", () => pressed(btn("Просрочено")));
    await page.setViewportSize({ width: 1024, height: 720 });
    await shot("09-small");
    await check(btn("Сбросить"), "очистить отметки и отбор, заблокировать пустую выгрузку", async () => {
      await pressed(btn("Просрочено"), false);
      assert.equal(await btn("В Excel").isEnabled(), false);
      assert.match(await el(".pay-export small").innerText(), /^0 дог\./);
      assert.deepEqual(await digest(), before, "просмотр изменил исходные данные");
    });
    await page.setViewportSize({ width: 1366, height: 768 });
  }
  async function upload() {
    await openImport();
    const csv =
      "Дата;Сумма;ID договора;Внешний ID;№ документа;Назначение платежа\r\n25.12.2026;15 000,55;" +
      seed.records[0].id +
      ";bank-qa;00045;Тестовая оплата\r\n";
    await el(".pay-import input[type=file]")
      .setInputFiles({ name: "Выписка.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
    await el(".pay-import-result").waitFor();
  }
  async function checkImport(before) {
    await journal();
    await upload();
    await shot("10-statement");
    const save = btn("Записать операции (1)");
    assert.equal(await save.isEnabled(), editor);
    assert.deepEqual(await digest(), before);
    if (!editor) {
      await escape();
      assert.deepEqual(await digest(), before, "предпросмотр в режиме чтения изменил данные");
      return;
    }
    await check(save, "до подтверждения операции не записаны", async () => {
      const confirm = page.getByRole("dialog", { name: "Записать поступления?" });
      await confirm.waitFor();
      assert.match(await confirm.innerText(), /Запишем только отмеченные строки/);
      assert.deepEqual(await digest(), before);
    });
    await check(btn("Записать"), "проверить сумму 315 000,55 ₽ и три операции в хранилище", async () => {
      await d.waitFor({ state: "detached" });
      const [records, ledger] = await digest();
      assert.equal(JSON.parse(records)[0].payload.paidAmount, 315000.55);
      const operations = JSON.parse(ledger).value.operations;
      assert.equal(operations.length, 3);
      assert.equal(operations[2].amount, 1500055);
      assert.equal(operations[2].allocations[0].contractId, seed.records[0].id);
    });
    const after = await digest();
    await upload();
    await page.getByText("Возможный дубль", { exact: true }).waitFor();
    assert.equal(await btn("Записать операции (0)").isEnabled(), false);
    await shot("11-duplicate");
    const batch = d.locator("details[open] .pay-import-tools select");
    await check(page.getByText(/История и отмена загрузки/), "проверить список загруженных пакетов", async () => {
      await batch.waitFor();
      assert.equal(await batch.locator("option").count(), 2);
      assert.ok(await btn("Отменить пакет").isDisabled());
    });
    await check(batch, "выбрать пакет, без причины отмена запрещена", async () => {
      assert.ok(await batch.inputValue());
      assert.ok(await btn("Отменить пакет").isDisabled());
    }, select({ index: 1 }));
    const reason = d.getByLabel("Причина отмены");
    await reason.fill("   ");
    assert.ok(await btn("Отменить пакет").isDisabled());
    await check(reason, "разрешить отмену после ввода причины", async () => {
      assert.ok(await btn("Отменить пакет").isEnabled());
      assert.deepEqual(await digest(), after);
    }, c => c.fill("Тест отмены"));
    const confirm = page.getByRole("dialog", { name: "Отменить загрузку?" });
    await check(btn("Отменить пакет"), "запросить подтверждение без изменения журнала", async () => {
      await confirm.waitFor();
      assert.match(await confirm.innerText(), /будут исключены из расчётов/);
      assert.deepEqual(await digest(), after);
    });
    await check(confirm.getByRole("button", { name: "Отменить пакет", exact: true }),
      "восстановить 300 000 ₽ и оставить отменённую операцию в журнале", async () => {
        await d.waitFor({ state: "detached" });
        const [records, ledger] = await digest();
        assert.equal(JSON.parse(records)[0].payload.paidAmount, 300000);
        assert.equal(JSON.parse(ledger).value.operations[2].cancelled, true);
      });
    console.log("OK — CSV preview, commit, duplicate detected, undo imported batch.");
  }
  async function checkMigration() {
    await page.evaluate(({ records }) => {
      delete records[0].payload.payments;
      localStorage.setItem("sbk-tools:records:contract-experience", JSON.stringify(records));
      localStorage.removeItem("sbk-tools:draft:contract-experience:payments-ledger-v1");
    }, seed);
    await page.reload();
    await btn("Платежи").waitFor();
    await journal();
    const original = await digest();
    await migration();
    const all = page.getByLabel(/Все неперенесённые/);
    if (!editor) {
      assert.equal(await all.count(), 0);
      assert.equal(await d.getByRole("checkbox").count(), 0);
      assert.match(await d.innerText(), /Только просмотр/);
      await closeMigration();
      assert.deepEqual(await digest(), original);
      return;
    }
    const transfer = btn("Перенести отмеченные · 1");
    await check(all, "отметить одну исходную карточку для переноса", async () => {
      assert.ok(await d.locator("tbody input[type=checkbox]").isChecked());
      assert.ok(await transfer.isEnabled());
      assert.deepEqual(await digest(), original);
    }, c => c.check());
    await shot("12-migration");
    await check(transfer, "перенести сальдо без новой операции и повторного переноса", async () => {
      await page.getByText(/Перенесено карточек/).waitFor();
      await closeMigration();
      await migration();
      assert.equal(await all.count(), 0);
      const [records, ledger] = await digest();
      assert.equal(JSON.parse(records)[0].payload.payments.legacy.paidAmount, 30000000);
      assert.equal(JSON.parse(ledger).value.operations.length, 0);
      await closeMigration();
    });
    console.log("OK — перенос исходной суммы без повторного поступления.");
  }
  async function checkCurrency() {
    // Separate synthetic rows avoid contaminating either the CSV or migration checks.
    await page.evaluate(record => {
      delete record.payload.payments;
      const records = Array.from({ length: 41 }, (_, i) => ({
        ...record, id: "currency-" + i,
        payload: { ...record.payload, number: "№ " + String(42 + i).padStart(4, "0"), currency: "", paidAmount: 428.16 },
      }));
      localStorage.setItem("sbk-tools:records:contract-experience", JSON.stringify(records));
      localStorage.removeItem("sbk-tools:draft:contract-experience:payments-ledger-v1");
    }, seed.records[0]);
    await page.reload();
    const rows = el(".pay-review tbody tr");
    await rows.first().waitFor();
    const before = await digest();
    assert.equal(await rows.count(), 20);
    for (const count of [40, 41]) {
      await check(btn("Показать ещё"), "сверить число строк и исходные суммы без валюты", async () => {
        assert.equal(await rows.count(), count);
        assert.equal(compact(await rows.last().locator("td").last().innerText()), "428,16");
        assert.equal(await btn("Показать ещё").count(), Number(count < 41));
      });
    }
    await tab("Договоры и этапы", ".pay-contract-register", async () => {
      assert.equal(await register.locator("tbody tr").count(), 41);
    });
    for (const index of [0, 20, 40]) {
      const row = register.locator("tbody tr").nth(index);
      const number = "№ " + String(42 + index).padStart(4, "0");
      assert.equal(await row.locator(".pay-register-name span").first().innerText(), number);
      await check(row.getByRole("button", { name: "Уточнить валюту договора", exact: true }),
        "открыть нужный договор без валюты и проверить права", async () => {
          await card.waitFor();
          assert.equal(await card.locator("h2").innerText(), "Договор " + number + " · АО «Пример»");
          assert.match(await card.locator(".pc-overview").innerText(), /валюта не указана/);
          assert.equal(await btn("Указать валюту").count(), Number(editor));
        });
      if (editor) await check(btn("Указать валюту"), "оставить валюту незаданной и выйти по Esc", async () => {
        await d.waitFor();
        assert.equal(await d.getByPlaceholder("RUB").inputValue(), "");
        await escape();
        assert.deepEqual(await digest(), before);
      });
      await check(btn("Условия и история"), "сверить исходную оплату без изменения карточки", async () => {
        await pressed(btn("Условия и история"));
        assert.match(compact(await card.locator(".pc-stack").first().innerText()), /Исходнаякарточка.*428,16/);
        assert.equal(await card.locator(".pc-stages").count(), 0);
      });
      await check(btn("Этапы"), "вернуться к этапам того же договора", async () => {
        await pressed(btn("Этапы"));
        await card.locator(".pc-stages").waitFor();
        assert.ok((await card.locator("h2").innerText()).includes(number));
      });
      await back(".pay-contract-register", async () => {
        assert.equal(await row.locator(".pay-register-name span").first().innerText(), number);
        assert.deepEqual(await digest(), before);
      });
    }
  }
  try {
    await page.goto("http://127.0.0.1:1428");
    await el(".pay-top").waitFor();
    assert.equal(await el(".workspace-access-chip strong").innerText(), mode);
    const before = await digest();
    await checkSummary(before);
    await presentation(false);
    await changeDate(false);
    await checkCharts(before);
    await checkViews(before);
    await checkImport(before);
    await checkMigration();
    await checkCurrency();
    const chat = el(".topbar .workspace-chat-button");
    for (const on of [true, false]) await check(chat, on ? "открыть чат рядом с реестром" : "свернуть чат и сохранить реестр", async () => {
      assert.equal(await chat.getAttribute("aria-expanded"), String(on));
      await el(".workspace-chat-pane").waitFor({ state: on ? "visible" : "hidden" });
      assert.equal(await register.locator("tbody tr").count(), 41);
      await pressed(btn("Договоры и этапы"));
    });
    assert.deepEqual(errors, []);
    console.log("OK — фильтр, просмотр, договор, срез, режим показа, журнал, выбор, календарь и импорт", mode);
  } catch (e) {
    console.error(errors, e);
    console.error((await el("body").innerText()).slice(-1350));
    await page.screenshot({ path: filename("error") });
    throw e;
  } finally {
    await page.close();
  }
}

try {
  for (const editor of [false, true]) await run(editor);
  assert.deepEqual(errors, []);
  console.log("Payments assertions passed", results.length);
} finally {
  writeFileSync(join(dir, "errors.json"), JSON.stringify(errors));
  emitQa("QA_VERIFIED", results);
  await browser.close();
}
