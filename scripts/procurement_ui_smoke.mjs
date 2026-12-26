// Disposable Chromium contexts and the localhost preview adapter only.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { collectInteractions, emitQa } from "./interaction_probe.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
const results = [];
const store = "sbk-tools:records:procurement";
const viewport = { width: 1366, height: 768 };
const compactWindow = { width: 760, height: 720 };
const title = n => "Учебная заявка 00" + n;
const all = [4, 1, 5, 2, 6, 3, 7], filtered = [1, 2, 3];
const btn = (root, name) => root.getByRole("button", { name, exact: true });
const select = value => target => target.selectOption(value);
const fill = value => target => target.fill(value);
const hide = locator => locator.waitFor({ state: "hidden" });

async function run(editor) {
  const errors = [];
  const page = await browser.newPage({ viewport, locale: "ru-RU", timezoneId: "Europe/Moscow", serviceWorkers: "block" });
  await collectInteractions(page);
  page.setDefaultTimeout(10000);
  page.on("pageerror", e => errors.push(String(e)));
  const mode = editor ? "Режим редактора" : "Режим просмотра";
  const list = page.locator(".procurement-list");
  const table = list.locator(".procurement-overview-table");
  const options = list.locator(".registry-display-options");
  const search = list.getByLabel("Поиск по закупкам", { exact: true });
  const status = list.getByLabel("Статус закупки", { exact: true });
  const drawer = page.locator(".procurement-drawer");
  const close = btn(drawer, "Закрыть карточку закупки");
  const save = btn(drawer, "Сохранить закупку");
  const name = drawer.locator(".bid-identity input[id$='-name']");
  const customer = drawer.locator(".bid-identity input[id$='-customer']");
  const subject = drawer.locator(".bid-identity textarea");
  const noCeiling = drawer.getByLabel("Заказчик не установил НМЦ", { exact: true });
  const section = drawer.locator(".procurement-section-select select");
  const records = () => page.evaluate(k => JSON.parse(localStorage.getItem(k)), store);
  const dialog = name => page.getByRole("dialog", { name, exact: true });
  const unchanged = async before => assert.deepEqual(await records(), before);
  const ready = async () => {
    await table.locator("tbody tr").nth(6).waitFor();
    assert.equal(await page.locator(".workspace-access-chip strong").innerText(), mode);
    assert.equal(await page.locator(".page-symbol").getAttribute("data-tool"), "procurement");
  };
  // Capture identity before controls disappear or change labels. Only successful
  // postconditions enter the verified ledger, including the original viewport.
  async function check(control, action, post, execute = target => target.click()) {
    await control.waitFor();
    const key = await control.evaluate(e => window.qaTarget(e));
    const { width, height } = page.viewportSize();
    assert.deepEqual(key.slice(0, 2), ["procurement", mode]);
    console.log("Procurement", mode, key[4], action);
    await execute(control);
    await post();
    assert.deepEqual(errors, []);
    results.push([...key, action, width, height]);
  }
  async function rows(ids) {
    assert.deepEqual(await table.locator("tbody .registry-identifier-text").allTextContents(), ids.map(title));
    assert.equal(await options.locator("strong").innerText(), "Найдено: " + ids.length);
    assert.equal(await table.locator("tbody button[aria-label^='Архивировать ']").count(), editor ? ids.length : 0);
  }
  async function columns() {
    const full = ["Закупка", "Заказчик", "Предмет", "НМЦ", "Площадка", "Подача", "Статус", "Матрица"];
    const short = ["Закупка", "Заказчик", "НМЦ", "Подача", "Статус"];
    const summary = options.locator("summary");
    const verify = async names => {
      assert.deepEqual(await table.locator("thead th").allTextContents(), [...names, "Действия"]);
      assert.deepEqual(await table.locator("tbody tr").evaluateAll(rs => rs.map(r => r.cells.length)), all.map(() => names.length + 1));
      assert.equal((await summary.textContent()).trim(), "Столбцы (" + names.length + ")");
      await rows(all);
    };
    await verify(short);
    await check(btn(options, "Подробно"), "показать восемь полей и сохранить выбор при перезагрузке", async () => {
      await verify(full);
      await page.reload();
      await ready();
      await verify(full);
      assert.equal(await btn(options, "Подробно").getAttribute("aria-pressed"), "true");
    });
    const checkboxes = options.getByRole("checkbox");
    await check(summary, "раскрыть восемь настроек столбцов", async () => {
      assert.equal(await checkboxes.count(), full.length);
      assert.equal(await options.locator("details").getAttribute("open"), "");
    });
    const mandatory = options.getByRole("checkbox", { name: full[0], exact: true });
    assert.ok(await mandatory.isDisabled());
    assert.ok(await mandatory.isChecked());
    // Playwright also waits for the associated input to become enabled on a
    // label click. Use the real pointer on the disabled checkbox itself.
    const columnKey = "sbk-registry-columns-procurement-v1";
    const selection = () => page.evaluate(k => localStorage.getItem(k), columnKey);
    const originalColumns = await selection();
    await check(mandatory, "нажать заблокированный флажок и проверить запрет скрытия столбца", async () => {
      assert.ok(await mandatory.isDisabled());
      assert.ok(await mandatory.isChecked());
      assert.equal(await selection(), originalColumns);
      await verify(full);
    }, async control => {
      await control.scrollIntoViewIfNeeded();
      const box = await control.boundingBox();
      assert.ok(box && box.width > 0 && box.height > 0);
      const x = box.x + box.width / 2, y = box.y + box.height / 2;
      assert.ok(await control.evaluate((e, [x, y]) =>
        e.matches(":disabled") && e === document.elementFromPoint(x, y), [x, y]));
      await page.mouse.click(x, y);
    });
    for (const label of full.slice(1)) {
      const field = options.getByRole("checkbox", { name: label, exact: true });
      for (const on of [false, true]) {
        assert.equal(await field.isChecked(), !on);
        await check(field, on ? "вернуть столбец на прежнюю позицию" : "скрыть только выбранный столбец", async () => {
          assert.equal(await field.isChecked(), on);
          await verify(on ? full : full.filter(n => n !== label));
        }, c => c.setChecked(on));
      }
    }
    await check(summary, "свернуть настройки и сохранить все поля", async () => {
      assert.equal(await options.locator("details").getAttribute("open"), null);
      await hide(options.locator(".column-options"));
      await verify(full);
    });
    await check(btn(options, "Кратко"), "вернуть пять основных полей и действия", async () => {
      assert.equal(await btn(options, "Кратко").getAttribute("aria-pressed"), "true");
      await verify(short);
    });
    await page.setViewportSize(compactWindow);
    const toggle = options.locator(".bid-table-switch");
    await toggle.waitFor();
    assert.equal(await table.getAttribute("data-stack"), "true");
    assert.ok(await table.locator("thead").isHidden());
    await check(toggle, "перейти от карточек к таблице с изменяемыми столбцами", async () => {
      await table.locator("thead").waitFor();
      assert.equal(await table.getAttribute("data-stack"), "false");
      assert.equal(await toggle.innerText(), "Список");
      await verify(short);
    });
    const grip = table.getByRole("separator", { name: "Ширина столбца «Закупка»" });
    const width = async () => Number(await grip.getAttribute("aria-valuenow"));
    const start = await width();
    assert.ok(start > 0);
    await grip.press("ArrowRight");
    await options.locator(".registry-reset-widths").waitFor();
    assert.equal(await width(), start + 8);
    await check(btn(options, "Сбросить ширину"), "восстановить ширину первой колонки", async () => {
      await hide(options.locator(".registry-reset-widths"));
      assert.equal(await width(), start);
      assert.equal(await options.locator(".registry-reset-widths").count(), 0);
    });
    await check(toggle, "вернуть компактный список без потери записей", async () => {
      await hide(table.locator("thead"));
      assert.equal(await table.getAttribute("data-stack"), "true");
      await rows(all);
    });
    await page.setViewportSize(viewport);
    await table.locator("thead").waitFor();
  }
  async function filters() {
    await check(search, "отобрать четыре строки по площадке, игнорируя регистр и пробелы",
      () => rows([1, 5, 2, 3]), fill("  сЕвЕр  "));
    await check(status, "пересечь поиск по площадке и статус подготовки",
      () => rows(filtered), select("Подготовка"));
    await check(status, "показать пустую выборку и причину несовпадения", async () => {
      await rows([]);
      assert.match(await list.locator(".empty-state").innerText(), /у них другой статус/);
    }, select("Победа"));
    await check(btn(list, "Снять ограничение по статусу"), "оставить поиск по площадке", async () => {
      assert.equal(await status.inputValue(), "");
      assert.equal((await search.inputValue()).trim(), "сЕвЕр");
      await rows([1, 5, 2, 3]);
    });
    await status.selectOption("Подготовка");
    await check(btn(list, "Снять ограничение по тексту"), "сохранить отбор по статусу", async () => {
      assert.equal(await search.inputValue(), "");
      assert.equal(await status.inputValue(), "Подготовка");
      await rows([1, 2, 6, 3]);
    });
    await check(search, "повторно ограничить выборку до трёх нужных заявок", () => rows(filtered), fill("Север"));
  }
  async function open(id, control = btn(list, "Открыть закупку " + title(id))) {
    await check(control, "сверить название, заказчика и права в открытой строке", async () => {
      await drawer.waitFor();
      assert.equal(await drawer.locator(".bid-heading h2").innerText(), title(id));
      assert.equal(await name.inputValue(), title(id));
      assert.equal(await customer.inputValue(), "Заказчик " + id);
      assert.equal(await customer.isDisabled(), !editor);
      assert.equal(await save.count(), Number(editor));
    });
  }
  async function closeCard(ids, before) {
    await check(close, "вернуться к прежним строкам без записи", async () => {
      await hide(drawer);
      await rows(ids);
      await unchanged(before);
      if (ids === filtered) {
        assert.equal(await search.inputValue(), "Север");
        assert.equal(await status.inputValue(), "Подготовка");
      }
    });
  }
  async function exerciseRows(ids, before) {
    for (const index of [0, Math.floor(ids.length / 2), ids.length - 1]) {
      const row = table.locator("tbody tr").nth(index);
      const id = ids[index];
      assert.equal(await row.locator(".registry-identifier-text").innerText(), title(id));
      for (const control of [row.locator(".sticky-cell button"), btn(row, "Открыть закупку " + title(id))]) {
        await open(id, control);
        await closeCard(ids, before);
      }
      const proposal = dialog("Цена для коммерческого предложения");
      await check(btn(row, "Создать КП из закупки " + title(id)), "сверить источник КП и запрет без готовой цены", async () => {
        await proposal.waitFor();
        assert.ok((await proposal.innerText()).includes("Закупка «" + title(id) + "»"));
        assert.ok(await btn(proposal, "Создать черновик КП").isDisabled());
        assert.ok(await proposal.locator("select").isDisabled());
      });
      await check(btn(proposal, "Отмена"), "закрыть выбор источника КП без создания документа", async () => {
        await hide(proposal);
        await rows(ids);
        await unchanged(before);
      });
      if (!editor) continue;
      const archive = dialog("Переместить закупку в архив?");
      await check(btn(row, "Архивировать " + title(id)), "сверить имя перед архивированием, запись ещё не изменена", async () => {
        await archive.waitFor();
        assert.equal(await archive.locator(".dialog-body p").first().innerText(), title(id));
        await unchanged(before);
      });
      await check(btn(archive, "Отмена"), "оставить выбранную строку в реестре", async () => {
        await hide(archive);
        await rows(ids);
        await unchanged(before);
      });
    }
  }

  // Verify a distinct visible marker of each destination, not just the value of the selector.
  async function visitStage(index, id, marker) {
    const buttons = drawer.locator(".procurement-workflow button");
    const dropdown = drawer.locator(".bid-stage-select select");
    const narrow = await dropdown.isVisible();
    await check(narrow ? dropdown : buttons.nth(index), "перейти на этап и проверить содержимое «" + marker + "»", async () => {
      assert.equal(await dropdown.inputValue(), id);
      assert.equal(await buttons.nth(index).getAttribute("aria-current"), "step");
      assert.equal(await drawer.locator(".procurement-workflow [aria-current=step]").count(), 1);
      assert.ok((await drawer.locator(".procurement-fields").first().innerText()).includes(marker), marker);
    }, narrow ? select(id) : c => c.click());
  }
  async function visitSection(value, marker) {
    await check(section, "открыть раздел с текстом «" + marker + "»", async () => {
      assert.equal(await section.inputValue(), value);
      assert.ok((await drawer.locator(".procurement-fields").first().innerText()).includes(marker), marker);
    }, select(value));
  }
  async function workflow(before) {
    await open(2);
    const review = drawer.locator(".bid-review-toggle");
    for (const on of [true, false]) await check(review, on ? "показать оценку закупки" : "свернуть оценку", async () => {
      assert.equal(await review.getAttribute("aria-expanded"), String(on));
      assert.equal(await drawer.locator(".bid-summary").isVisible(), on);
    });
    for (const on of [true, false]) await check(btn(drawer, on ? "Развернуть" : "Свернуть"), "изменить размер и сохранить открытую заявку", async () => {
      assert.equal(await drawer.evaluate(e => e.classList.contains("bid-expanded")), on);
      assert.equal(await name.inputValue(), title(2));
    });
    await visitSection("compliance", "Матрица соответствия");
    assert.equal(await btn(drawer, "Добавить требование").isDisabled(), !editor);
    await visitSection("s2:requirements", "Матрица требований и доказательств");
    await visitSection("s2:questions", "Добавить вопрос");
    await visitStage(1, "decision", "Подтверждение решения");
    assert.equal(await btn(drawer, "Подтвердить решение").isDisabled(), !editor);
    await visitSection("s2:participation-coverage", "Варианты участия");
    await visitSection("s2:risks", "Текст проекта договора");
    await visitSection("s2:contract-comparison", "Сверка договора с отправленным предложением");
    await visitStage(2, "price", "Расчёты");
    await visitSection("s2:finance", "Добавить сценарий");
    await visitSection("rebid", "Мастер переторжки");
    assert.ok(await btn(drawer, "Экспорт таблицы").isDisabled());
    await visitStage(3, "team", "Условие подбора");
    await visitSection("partners", "Партнёры и консорциум");
    await visitSection("s2:resources", "Добавить назначение");
    await visitStage(4, "documents", "Поиск по документам");
    const query = drawer.getByPlaceholder("Текст, имя файла, страница, лист или ячейка");
    await check(query, "проверить пустой поиск по документам", async () => {
      await drawer.getByText("Совпадений нет.", { exact: true }).waitFor();
      await unchanged(before);
    }, fill("несуществующий файл"));
    await visitSection("s2:revision-comparison", "Что изменилось в ТЗ");
    await visitSection("exports", "Документы заявки");
    await check(btn(drawer, "Сводка и матрица HTML"), "прочитать скачанную сводку без НМЦ и сверить неподтверждённое основание", async () => {
      await unchanged(before);
    }, async control => {
      const [file] = await Promise.all([page.waitForEvent("download"), control.click()]);
      assert.equal(file.suggestedFilename(), title(2) + "-сводка.html");
      assert.equal(await file.failure(), null);
      const html = await readFile(await file.path(), "utf8");
      assert.ok(html.includes(title(2)));
      assert.ok(html.includes("Заказчик не установил"));
      assert.ok(html.includes("ТЗ &lt;2&gt;"));
      assert.ok(html.includes("<td>Требует уточнения</td>"));
      assert.ok(!html.includes("<td>Подтверждено</td>"));
    });
    await visitStage(5, "submission", "Незакрытые действия");
    await visitSection("checklist", "Чек-лист подачи");
    await visitSection("s2:application", "Блокирующие замечания");
    await visitStage(6, "result", "Начальная цена");
    assert.equal(await section.count(), 0);
    await page.setViewportSize(compactWindow);
    await drawer.locator(".bid-stage-select select").waitFor();
    await visitStage(0, "requirements", "Подача заявки");
    assert.equal(await name.inputValue(), title(2));
    await closeCard(filtered, before);
    await page.setViewportSize(viewport);
  }
  async function edit(before) {
    const source = dialog("Сверить с закупками");
    await check(btn(list, "Из письма или таблицы"), "проверить форматы, исходный тип письма и отсутствие автозаписи", async () => {
      await source.waitFor();
      assert.match(await source.innerText(), /EML, HTML, TXT, CSV и XLSX/);
      assert.equal(await source.locator("select").inputValue(), "Входящее");
      assert.ok(await btn(source, "Открыть файл").isEnabled());
      await unchanged(before);
    });
    for (const kind of ["Пересылка", "Черновик", "Отправленное", "Входящее"]) {
      await check(source.locator("select"), "выбрать тип «" + kind + "» без обращения к почте", async () => {
        assert.equal(await source.locator("select").inputValue(), kind);
        await unchanged(before);
      }, select(kind));
    }
    await page.keyboard.press("Escape");
    await hide(source);
    await check(btn(list, "Добавить закупку"), "открыть пустую карточку без немедленной записи", async () => {
      await drawer.waitFor();
      assert.equal(await drawer.locator(".bid-heading h2").innerText(), "Новая закупка");
      assert.equal(await name.inputValue(), "");
      assert.equal(await customer.inputValue(), "");
      assert.ok(await save.isEnabled());
      await unchanged(before);
    });
    const newTitle = "Проверка «Запрос цены»";
    const original = "Обследование <лота> & анализ";
    const corrected = "Уточнённый предмет\nВторой этап";
    const validKeys = await Promise.all([name, customer, subject].map(f => f.evaluate(e => window.qaTarget(e))));
    await name.fill("   ");
    await check(save, "отклонить пробелы и подсветить три обязательных поля", async () => {
      await drawer.locator(".procurement-validation-summary").waitFor();
      for (const field of [name, customer, subject]) assert.equal(await field.getAttribute("aria-invalid"), "true");
      await unchanged(before);
    });
    for (const [field, value] of [[name, newTitle], [customer, "Учебная организация"], [subject, original]]) {
      await check(field, "проверить введённый текст и снятие ошибки поля", async () => {
        assert.equal(await field.inputValue(), value);
        assert.equal(await field.getAttribute("aria-invalid"), "false");
      }, fill(value));
    }
    const dimensions = page.viewportSize();
    for (const key of validKeys) results.push([...key, "после ошибки поле приняло контрольное значение, сообщение снято", dimensions.width, dimensions.height]);
    const bidStatus = drawer.locator(".bid-dates select");
    await check(bidStatus, "потребовать основание для подготовки заявки без НМЦ", async () => {
      assert.equal(await bidStatus.inputValue(), "Подготовка");
      assert.match(await drawer.locator(".procurement-validation-summary").innerText(), /НМЦ/);
    }, select("Подготовка"));
    await check(noCeiling, "разрешить коммерческую заявку без цены заказчика", async () => {
      assert.ok(await noCeiling.isChecked());
      await hide(drawer.locator(".procurement-validation-summary"));
      assert.equal(await drawer.getByPlaceholder("Без НМЦ").inputValue(), "");
    }, c => c.check());
    const date = drawer.locator("[data-sbk-deadline]");
    await check(date, "принять 29 февраля високосного года", async () => {
      assert.equal(await date.inputValue(), "2028-02-29");
      await unchanged(before);
    }, fill("2028-02-29"));
    const persisted = async expected => {
      const current = await records();
      assert.equal(current.length, before.length + 1);
      const entry = current.find(r => r.title === newTitle);
      assert.ok(entry && !entry.archived);
      assert.deepEqual(current.filter(r => r.id !== entry.id), before);
      assert.equal(entry.payload.name, newTitle);
      assert.equal(entry.payload.customer, "Учебная организация");
      assert.equal(entry.payload.subject, expected);
      assert.equal(entry.payload.status, "Подготовка");
      assert.equal(entry.payload.submissionDeadline, "2028-02-29");
      assert.equal(entry.payload.nmc, 0);
      assert.equal(entry.payload.nmcNotRequired, true);
      return entry.id;
    };
    const persist = async expected => {
      await check(save, "сохранить только выбранную запись и сверить реквизиты в хранилище", async () => {
        // The first save remounts the drawer under the new record ID.
        // Wait for the clean state shared by new and existing records.
        await drawer.locator(".bid-heading p").filter({ hasText: /· сохранено / }).waitFor();
        assert.equal(await drawer.locator(".bid-heading h2").innerText(), newTitle);
        assert.equal(await subject.inputValue(), expected);
        assert.ok(await save.isEnabled());
        await persisted(expected);
      });
      await close.click();
      await hide(drawer);
    };
    const reopen = async expected => {
      await page.reload();
      await ready();
      await check(btn(list, "Открыть закупку " + newTitle), "повторно открыть после перезагрузки и сверить сохранённые значения", async () => {
        await drawer.waitFor();
        assert.equal(await subject.inputValue(), expected);
        assert.equal(await date.inputValue(), "2028-02-29");
        assert.ok(await noCeiling.isChecked());
        assert.equal(await bidStatus.inputValue(), "Подготовка");
      });
    };
    await persist(original);
    const id = await persisted(original);
    await reopen(original);
    const snapshot = await records();
    await subject.fill(corrected);
    const discard = dialog("Закрыть без сохранения?");
    await check(close, "показать предупреждение и оставить исходную запись неизменной", async () => {
      await discard.waitFor();
      await unchanged(snapshot);
    });
    await check(btn(discard, "Отмена"), "вернуться к введённому тексту", async () => {
      await hide(discard);
      assert.equal(await subject.inputValue(), corrected);
      await unchanged(snapshot);
    });
    await page.keyboard.press("Escape");
    await discard.waitFor();
    await check(btn(discard, "Закрыть без сохранения"), "отбросить изменение и сохранить исходные данные", async () => {
      await hide(drawer);
      await unchanged(snapshot);
    });
    await reopen(original);
    await check(subject, "ввести двухстрочное исправление предмета и сохранить", async () => {
      assert.equal(await subject.inputValue(), corrected);
      await persist(corrected);
    }, fill(corrected));
    await reopen(corrected);
    assert.equal(await persisted(corrected), id);
    await close.click();
    await hide(drawer);
  }

  try {
    await page.clock.setFixedTime(new Date("2026-12-25T10:00:00Z"));
    if (!editor) await page.route(/\/src\/lib\/storage\.ts(?:\?.*)?$/, async route => {
      const response = await route.fetch();
      const body = (await response.text()).replace("editor: true,", "editor: false,");
      await route.fulfill({ response, body });
    });
    await page.addInitScript(() => localStorage.setItem("sbk-tools:last-tool", "procurement"));
    await page.goto("http://127.0.0.1:1428");
    await list.waitFor();
    // Seed once, so reloads test the actual saved data rather than restoring fixtures.
    const before = await page.evaluate(async ({ key, order }) => {
      const { emptyProcurement, emptyRequirement } = await import("/src/modules/procurement/types.ts");
      const at = "2026-12-24T11:00:00Z";
      const entries = order.map(id => {
        const name = "Учебная заявка 00" + id;
        const payload = {
          ...emptyProcurement(), name, customer: "Заказчик " + id, subject: "Аудит " + id,
          platform: [1, 2, 3, 5].includes(id) ? "Север" : "Юг",
          status: [1, 2, 3, 6].includes(id) ? "Подготовка" : "Черновик",
          submissionDeadline: "2027-01-30", nmc: id === 2 ? 0 : 100000 * id, nmcNotRequired: id === 2,
          requirements: id === 2 ? [{
            ...emptyRequirement(), text: "Сертификат специалиста", evidenceKind: "Сотрудник",
            source: "ТЗ <2>", status: "Подтверждено",
          }] : [],
        };
        return { id: "qa-" + id, title: name, payload, archived: false, createdAt: at, updatedAt: at };
      });
      localStorage.setItem(key, JSON.stringify(entries));
      return entries;
    }, { key: store, order: all });
    await page.reload();
    await ready();
    assert.equal(await btn(list, "Добавить закупку").count(), Number(editor));
    assert.equal(await btn(list, "Из письма или таблицы").count(), Number(editor));
    await columns();
    await exerciseRows(all, before);
    await filters();
    await exerciseRows(filtered, before);
    await workflow(before);
    await check(btn(list, "Сбросить все"), "вернуть семь строк и очистить оба поля", async () => {
      assert.equal(await search.inputValue(), "");
      assert.equal(await status.inputValue(), "");
      await rows(all);
      await unchanged(before);
    });
    if (editor) await edit(before);
    else await unchanged(before);
    assert.deepEqual(errors, []);
  } catch (reason) {
    console.error(mode, errors, (await page.locator("body").innerText()).slice(-1200));
    throw reason;
  } finally {
    await page.close();
  }
}

try {
  const failures = [];
  for (const editor of [false, true]) {
    try { await run(editor); }
    catch (error) { failures.push(error); }
  }
  if (failures.length) throw new AggregateError(failures, "Не прошли проверки закупок");
  console.log("Procurement assertions passed", results.length);
} finally {
  emitQa("QA_VERIFIED", results);
  await browser.close();
}
