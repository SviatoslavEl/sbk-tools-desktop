// Isolated localhost preview. No desktop profile or shared database is opened.
// XLSX checks cover the exact request sent to the writer, not a file on disk.
import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
import { collectInteractions, emitQa } from "./interaction_probe.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
// CI can run just the gaps from the previous acceptance run, or a comma-separated
// subset of stage names. A normal invocation still includes the existing suite.
const requested = process.env.SBK_COMPANY_STAGES || process.argv[2] || "all";
const stagesRequested = new Set(requested.split(","));
const stagesRun = new Set();
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true });
const key = "sbk-tools:draft:contract-experience:company-directory-v1";
const results = [], failures = [];
const btn = (root, name) => root.getByRole("button", { name, exact: true });
const hidden = locator => locator.waitFor({ state: "hidden" });
const fill = value => control => control.fill(value);
const choose = value => control => control.selectOption(value);
const enter = control => control.press("Enter");
const external = [0, 1, 2, 3, 4, 5, 6], internal = [7, 8], all = [...external, ...internal];
const filtered = [0, 1, 3, 5, 6], marked = [0, 3, 6];

async function preview(page, editor) {
  // Only preview adapters are substituted. The app still handles access, version
  // comparison, updates, link resolution, form validation and export composition.
  // Reloads must re-read business data, but the Vite adapter source is immutable
  // for a given URL. Never share the transformed module between the two roles.
  const modules = new Map();
  await page.route(/^http:\/\/127\.0\.0\.1:1428\/src\/lib\/(storage|networkDiagnostics|files)\.ts(?:\?.*)?$/, async route => {
    const url = route.request().url();
    const deliver = body => route.fulfill({ contentType: "application/javascript; charset=utf-8", body });
    if (modules.has(url)) return deliver(modules.get(url));
    const response = await route.fetch({ maxRetries: 2, maxRedirects: 0 });
    assert.ok(response.ok(), "Не удалось загрузить адаптер Vite: " + response.status());
    let body = await response.text();
    const before = (name, code) => {
      const pattern = new RegExp("function " + name + "\\s*\\([^)]*\\)\\s*\\{");
      assert.ok(pattern.test(body), "Не найден адаптер " + name);
      body = body.replace(pattern, head => head + "\n" + code + "\n");
    };
    const path = new URL(url).pathname;
    if (path.endsWith("storage.ts")) {
      body = body.replace("editor: true,", "editor: window.qaCompanyEditor ?? " + editor + ",");
      before("writeXlsx", 'if (window.qaCompanySheets) { window.qaCompanySheets.push(structuredClone([arguments[0], arguments[1]])); return; }');
      before("recordHistory", 'if (window.qaCompanyHistory && arguments[0] === "contract-experience") return structuredClone(window.qaCompanyHistory[arguments[1]] ?? []);');
      before("copyAttachment", [
        'if (window.qaCompanyFiles && arguments[1] === "contract-experience") {',
        '  window.qaCompanyFiles.copies.push(arguments[0]);',
        '  const f = window.qaCompanyFiles.meta[arguments[0]];',
        '  if (!f || f.error) throw new Error(f?.error || "Нет такого тестового файла");',
        '  return structuredClone(f);',
        '}',
      ].join("\n"));
    } else if (path.endsWith("files.ts")) {
      before("chooseOpenPath", "if (window.qaCompanyFiles) return window.qaCompanyFiles.picks.shift()?.[0] ?? null;");
      before("chooseOpenPaths", "if (window.qaCompanyFiles) return window.qaCompanyFiles.picks.shift() ?? [];");
    } else {
      before("invoke", 'if (window.qaCompanyFiles && arguments[0] === "open_document_path") { window.qaCompanyFiles.opened.push(arguments[1].path); return Promise.resolve(); }');
    }
    modules.set(url, body);
    await deliver(body);
  });
  await page.goto("http://127.0.0.1:1428");
  await page.locator(".sidebar").waitFor();
  const companies = await page.evaluate(async ({ key, filtered }) => {
    const { emptyCompany } = await import("/src/modules/contracts/companies.ts");
    const companies = [
      "АО «Пример»", "Компания 1", "Компания 2", "Компания 3", "Компания 4",
      "Компания 5", "Компания 6", "Филиал 7", "Филиал 8", "Архивная", "Недоступная",
    ].map((name, i) => ({
      ...emptyCompany("2026-01-01T10:00:00Z", "qa-co-" + i),
      name, scope: i === 7 || i === 8 ? "internal" : "external",
      inn: String(19 - i).padStart(10, "0"), kpp: "77100100" + (i % 10),
      address: "Тестовый адрес " + i, notes: filtered.includes(i) ? "Подборка" : "",
      archived: i === 9, accessDenied: i === 10,
      decisionMakers: [{
        id: "p" + i, fullName: "Контакт " + (9 - i), phone: "+000" + i, isPrimary: true,
        position: "", department: "", notes: "", email: "qa" + i + "@example.test",
      }],
      authorizedSigners: [7, 8].includes(i) ? [{
        id: "s" + i, fullName: "Подписант " + (10 - i), position: "", powerOfAttorneyNumber: "",
        issuedAt: "", expiresAt: "", notes: "", document: {},
      }] : [],
      affiliations: i % 2 ? [{ id: "a" + i, type: "Иная связь", targetCompanyId: "qa-co-0", note: "" }] : [],
    }));
    localStorage.setItem(key, JSON.stringify({ value: { schemaVersion: 3, companies }, savedAt: new Date().toISOString() }));
    localStorage.setItem("sbk-tools:last-tool", "counterparties");
    localStorage.setItem("sbk-tools:records:contract-experience", "[]");
    return companies;
  }, { key, filtered });
  await page.reload();
  return companies;
}

async function run(editor) {
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 }, locale: "ru-RU", timezoneId: "Europe/Moscow" });
  const errors = [];
  // Only the synthetic local Vite application is reachable. The model endpoint
  // shown by its preset is configuration data and must never receive traffic.
  await page.route(url => /^https?:$/.test(url.protocol) && url.origin !== "http://127.0.0.1:1428", route => {
    errors.push("Попытка запроса за пределами изолированной страницы");
    return route.abort("blockedbyclient");
  });
  const mode = editor ? "Режим редактора" : "Режим просмотра";
  page.on("pageerror", e => errors.push(String(e)));
  await collectInteractions(page);
  await page.clock.setFixedTime(new Date("2026-12-25T10:00:00Z"));
  page.setDefaultTimeout(9000);
  const registry = page.locator(".counterparties-tool");
  const table = registry.locator(".registry-counterparties-table");
  const rows = table.locator("tbody tr");
  const search = registry.locator(".search-box input");
  const archive = registry.getByLabel("Архив", { exact: true });
  const sizes = registry.getByLabel("Строк на странице", { exact: true });
  const selectAll = table.getByLabel("Выбрать всех найденных контрагентов");
  const dialog = name => page.getByRole("dialog", { name, exact: true });
  const card = dialog("Карточка компании");
  const add = btn(registry, "Добавить компанию");
  const read = () => page.evaluate(k => JSON.parse(localStorage.getItem(k)), key);
  const digest = () => page.evaluate(k => [localStorage.getItem(k), localStorage.getItem("sbk-tools:records:contract-experience")], key);
  let companies;
  const name = i => companies[i].name;
  const tick = i => table.getByLabel("Выбрать контрагента " + name(i), { exact: true });
  const openButton = i => btn(table, (editor ? "Редактировать" : "Открыть") + " контрагента " + name(i));

  // Labels change on click. Capture the original control but credit it only after verification.
  async function check(control, action, post, execute = c => c.click()) {
    await control.waitFor();
    const target = await control.evaluate(e => window.qaTarget(e));
    assert.deepEqual(target.slice(0, 2), ["counterparties", mode]);
    const { width, height } = page.viewportSize();
    console.log("Companies", mode, target[4].slice(0, 64), action);
    await execute(control);
    await post();
    assert.deepEqual(errors, []);
    results.push([...target, action, width, height]);
  }
  async function expectRows(indices) {
    const expected = indices.map(name);
    await page.waitForFunction(names => {
      const shown = Array.from(document.querySelectorAll(".registry-counterparties-table tbody .sticky-cell strong"), el => el.textContent);
      return JSON.stringify(shown) === JSON.stringify(names);
    }, expected);
    assert.deepEqual(await rows.locator(".sticky-cell strong").allTextContents(), expected);
  }
  async function counts(found, selected) {
    const label = await registry.locator(".registry-display-options").innerText();
    assert.deepEqual(label.match(/Найдено:\s*(\d+)\s*·\s*выбрано:\s*(\d+)/)?.slice(1), [String(found), String(selected)]);
  }
  const scope = (label, expected) => check(btn(registry, label), "сменить раздел и проверить состав списка", async () => {
    await expectRows(expected);
    assert.equal(await btn(registry, label).getAttribute("aria-pressed"), "true");
    assert.equal(await registry.locator(".scope-switcher [aria-pressed=true]").count(), 1);
    await counts(expected.length, 0);
  });
  const toggleArchive = (value, expected) => check(archive, "сверить архив и действующие карточки отдельно", async () => {
    await expectRows(expected);
    assert.equal(await archive.isChecked(), value);
    assert.equal(await add.count(), value ? 0 : 1);
    await counts(expected.length, 0);
  });
  const query = (value, expected) => check(search, "сверить отбор по запросу и счётчик", async () => {
    await expectRows(expected);
    await counts(expected.length, 0);
    if (!expected.length) await registry.getByText("Нет совпадений", { exact: true }).waitFor();
  }, fill(value));

  async function filtersAndSort() {
    await scope("Внутренние", internal);
    await scope("Все", all);
    // Expected row identities for each direction, including equal keys and missing signers.
    const reverse = [...all].reverse();
    const orders = [
      [reverse, all], [reverse, all], [reverse, all],
      [[...external, 8, 7], [7, 8, ...external]], [all, reverse],
      [[0, 2, 4, 6, 8, 1, 3, 5, 7], [1, 3, 5, 7, 0, 2, 4, 6, 8]],
    ];
    const sort = (i, ascending, expected) => check(table.locator(".sortable-header").nth(i),
      "проверить порядок всех строк " + (ascending ? "по возрастанию" : "по убыванию"), async () => {
        await expectRows(expected);
        const headers = table.locator("thead th[aria-sort]");
        assert.equal(await headers.nth(i).getAttribute("aria-sort"), ascending ? "ascending" : "descending");
        assert.equal(await table.locator(".sortable-header[aria-pressed=true]").count(), 1);
      }, enter);
    for (const [i, pair] of orders.entries()) {
      await sort(i, i !== 0, pair[0]);
      await sort(i, i === 0, pair[1]);
    }
    await sort(0, true, all);
    await scope("Внешние", external);
    await toggleArchive(true, [9]);
    await toggleArchive(false, external);
    await query(companies[0].inn, [0]);
    await query("qa3@example.test", [3]);
    await query("неттакогоконтрагента", []);
    await check(btn(registry, "Сбросить фильтры"), "очистить запрос и вернуть все действующие компании", async () => {
      await expectRows(all);
      assert.equal(await search.inputValue(), "");
      assert.equal(await btn(registry, "Все").getAttribute("aria-pressed"), "true");
    });
    await scope("Внешние", external);
  }

  async function openCard(i, control) {
    const active = editor ? card : dialog("Просмотр: " + name(i));
    await check(control, "открыть нужную компанию и сверить название, ИНН и права", async () => {
      await active.waitFor();
      assert.equal(await active.locator("header h2").first().innerText(), name(i));
      if (editor) {
        assert.equal(await active.getByLabel("ИНН", { exact: true }).inputValue(), companies[i].inn);
        assert.equal(await btn(active, "Сохранить компанию").isEnabled(), true);
      } else {
        assert.ok((await active.innerText()).includes(companies[i].inn));
        assert.equal(await active.locator("input:enabled,textarea:enabled,select:enabled").count(), 0);
        assert.equal(await btn(active, "Сохранить компанию").count(), 0);
      }
    });
    return active;
  }
  async function inspectCards() {
    for (const i of marked) {
      const active = await openCard(i, btn(table, name(i)));
      await check(btn(active, editor ? "Отмена" : "Закрыть просмотр"), "закрыть карточку без изменений", async () => {
        await hidden(active);
        await expectRows(external);
      });
    }
    const active = await openCard(0, openButton(0));
    await btn(active, editor ? "Отмена" : "Закрыть просмотр").click();
    await hidden(active);
    const title = "История изменений: " + name(0);
    const history = dialog(title);
    await check(btn(table, title), "проверить историю нужной компании без сохранённых версий", async () => {
      await history.getByText(/Сохранённых изменений пока нет/).waitFor();
      assert.equal(await history.locator("h2").innerText(), title);
      assert.equal(await history.getByRole("button", { name: /Восстановить/ }).count(), 0);
    });
    await check(btn(history, "Закрыть окно «" + title + "»"), "вернуться из истории к списку", async () => {
      await hidden(history);
      await expectRows(external);
    });
  }

  async function chatPane() {
    const toggle = page.locator(".topbar .workspace-chat-button");
    const pane = page.locator(".workspace-chat-pane");
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    for (const expanded of [true, false]) {
      await check(toggle, "проверить боковую панель и сохранность списка", async () => {
        await pane.waitFor({ state: expanded ? "visible" : "hidden" });
        assert.equal(await toggle.getAttribute("aria-expanded"), String(expanded));
        await expectRows(external);
      });
    }
  }

  async function verifyDisabled(control) {
    const before = await digest();
    await check(control, "попытка нажать недоступную кнопку, форма закрыта и данные прежние", async () => {
      assert.equal(await control.isDisabled(), true);
      assert.equal(await page.getByRole("dialog").count(), 0);
      assert.deepEqual(await digest(), before);
    }, async target => {
      await target.scrollIntoViewIfNeeded();
      assert.equal(await target.isDisabled(), true);
      const center = await target.evaluate(button => {
        const r = button.getBoundingClientRect();
        const x = r.x + r.width / 2, y = r.y + r.height / 2;
        return { x, y, hit: button.contains(document.elementFromPoint(x, y)) };
      });
      assert.equal(center.hit, true);
      await page.mouse.click(center.x, center.y);
    });
  }

  async function exportSelection() {
    const sheets = () => page.evaluate(() => window.qaCompanySheets);
    await page.evaluate(() => { window.qaCompanySheets = []; });
    const modal = dialog("Контрагенты в Excel");
    const field = label => modal.getByLabel(label, { exact: true });
    const current = "Текущая выборка (5)", selected = "Только отмеченные (3)", entire = "Весь список (9)";
    const open = () => check(btn(registry, "Выгрузить в Excel"), "сверить три набора карточек, их объём и ограничения контактов", async () => {
      await modal.waitFor();
      assert.equal(await field(current).isChecked(), true);
      for (const label of [selected, entire]) assert.equal(await field(label).isEnabled(), true);
      for (const label of ["Рабочие контакты", "Лица, принимающие решения", "Телефон", "Электронная почта"]) {
        assert.equal(await field(label).isChecked(), false);
        assert.equal(await field(label).isEnabled(), editor);
      }
    });
    let count = 0;
    for (const [label, indices] of [[selected, marked], [current, filtered], [entire, all]]) {
      await open();
      if (label !== current) await check(field(label), "выбрать состав выгрузки и снять прежнюю отметку", async () => {
        assert.equal(await field(label).isChecked(), true);
        assert.equal(await field(current).isChecked(), false);
      });
      const contacts = editor && label === selected;
      const extra = ["ID карточки", ...(contacts ? ["Телефон", "Электронная почта"] : [])];
      for (const column of extra) await check(field(column), "добавить столбец к выгрузке", async () => {
        assert.equal(await field(column).isChecked(), true);
      });
      const headers = ["Краткое наименование", "Полное наименование", "ИНН", "КПП", "ОГРН", "Адрес", "Тип компании", ...extra];
      const data = indices.map(i => {
        const c = companies[i];
        return ["", c.name, c.inn, c.kpp, "", c.address, internal.includes(i) ? "Внутренняя" : "Внешняя",
          c.id, ...(contacts ? [c.decisionMakers[0].phone, c.decisionMakers[0].email] : [])];
      });
      await check(btn(modal, "Сохранить XLSX"), "сверить имя, заголовки и все строки запроса на запись XLSX, " + label, async () => {
        await modal.getByText("Выгружено компаний · " + indices.length, { exact: true }).waitFor();
        const payloads = await sheets();
        assert.equal(payloads.length, ++count);
        assert.deepEqual(payloads.at(-1), ["Контрагенты_2026-12-25.xlsx", {
          sheetName: "Контрагенты", dateColumns: [], rows: [headers, ...data],
        }]);
      });
      await check(btn(modal, "Закрыть"), "вернуться к последней странице с прежним выбором", async () => {
        await hidden(modal);
        await expectRows([6]);
        await counts(5, 3);
      });
    }
    await open();
    await check(btn(modal, "Отмена"), "закрыть без нового запроса записи", async () => {
      await hidden(modal);
      assert.equal((await sheets()).length, count);
      await counts(5, 3);
    });
  }

  async function selectionAndExport() {
    await query("Подборка", filtered);
    const pageButton = (label, expected, n, selected) => check(btn(registry, label), "проверить страницу и сохранение отметок", async () => {
      await expectRows(expected);
      await counts(5, selected);
      await registry.getByText(n + " из 3", { exact: true }).waitFor();
    });
    await check(sizes, "по две строки, три страницы и блокировка возврата с первой", async () => {
      await expectRows([0, 1]);
      await counts(5, 0);
      await registry.getByText("1 из 3", { exact: true }).waitFor();
      assert.equal(await btn(registry, "Назад").isDisabled(), true);
    }, choose("2"));
    for (const value of [true, false]) {
      await check(selectAll, value ? "выбрать найденные на всех страницах" : "снять все отметки", async () => {
        assert.equal(await selectAll.isChecked(), value);
        await counts(5, value ? 5 : 0);
        assert.equal(await rows.locator("input:checked").count(), value ? 2 : 0);
      });
      if (value) {
        await pageButton("Далее", [3, 5], 2, 5);
        assert.equal(await tick(3).isChecked(), true);
        assert.equal(await tick(5).isChecked(), true);
        await pageButton("Назад", [0, 1], 1, 5);
      }
    }
    for (const [p, i] of marked.entries()) {
      if (p) await pageButton("Далее", p === 1 ? [3, 5] : [6], p + 1, p);
      await check(tick(i), "отметить карточку и проверить частичный выбор", async () => {
        assert.equal(await tick(i).isChecked(), true);
        assert.equal(await selectAll.evaluate(input => input.indeterminate), true);
        await counts(5, p + 1);
      });
    }
    assert.equal(await btn(registry, "Далее").isDisabled(), true);
    if (!editor) await verifyDisabled(btn(registry, "В архив выбранные (3)"));
    await exportSelection();
    await check(sizes, "вернуть одну страницу и проверить все три отмеченные строки", async () => {
      await expectRows(filtered);
      await counts(5, 3);
      for (const i of filtered) assert.equal(await tick(i).isChecked(), marked.includes(i));
    }, choose("25"));
    await check(btn(registry, "Снять выбор"), "проверить снятие всех отметок и скрытие групповой команды", async () => {
      await counts(5, 0);
      assert.equal(await table.locator("input:checked").count(), 0);
      assert.equal(await btn(registry, "В архив выбранные (3)").count(), 0);
    });
  }

  async function changeCompany() {
    if (!editor) {
      await verifyDisabled(add);
      await expectRows(external);
      return;
    }
    const before = await digest();
    const fullName = card.getByLabel("Полное название *", { exact: true });
    const inn = card.getByLabel("ИНН", { exact: true });
    const address = card.getByLabel("Адрес", { exact: true });
    const save = btn(card, "Сохранить компанию");
    const discard = dialog("Закрыть без сохранения?");
    await check(add, "открыть новую пустую карточку", async () => {
      await card.getByText("Новая компания", { exact: true }).waitFor();
      assert.equal(await fullName.inputValue(), "");
      assert.equal(await inn.inputValue(), "");
    });
    const reject = (message, label) => check(save, label, async () => {
      await card.getByRole("alert").filter({ hasText: message }).waitFor();
      assert.deepEqual(await digest(), before);
    });
    await reject("Укажите полное название компании.", "отклонить пустую карточку без записи");
    await check(fullName, "обновить заголовок при вводе названия", async () => {
      assert.equal(await card.locator("header h2").first().innerText(), "Пробный филиал");
    }, fill("Пробный филиал"));
    await check(inn, "проверить ошибку короткого ИНН", async () => {
      assert.equal(await inn.getAttribute("aria-invalid"), "true");
    }, fill("123"));
    await reject("ИНН", "отклонить короткий ИНН без записи");
    await inn.fill(companies[0].inn);
    await reject("Компания с таким ИНН уже есть", "не допустить повторный ИНН без разных КПП филиалов");
    await check(btn(card, "Отмена"), "запросить подтверждение потери изменений", () => discard.waitFor());
    await check(btn(discard, "Отмена"), "оставить форму и ввод на месте", async () => {
      await hidden(discard);
      assert.equal(await fullName.inputValue(), "Пробный филиал");
      assert.equal(await inn.inputValue(), companies[0].inn);
    });
    await btn(card, "Отмена").click();
    await check(btn(discard, "Закрыть без сохранения"), "отбросить ввод без изменения справочника", async () => {
      await hidden(discard);
      await hidden(card);
      assert.deepEqual(await digest(), before);
    });
    await openCard(0, openButton(0));
    const updated = "Адрес для повторного открытия";
    await check(address, "пометить изменение без преждевременной записи", async () => {
      await card.getByText("Есть несохранённые изменения", { exact: true }).waitFor();
      assert.deepEqual(await digest(), before);
    }, fill(updated));
    await check(save, "проверить запись одного адреса и повторное открытие после перезагрузки", async () => {
      await hidden(card);
      const stored = (await read()).value.companies;
      assert.equal(stored.length, companies.length);
      assert.equal(stored.find(c => c.id === companies[0].id).address, updated);
      assert.deepEqual(stored.filter(c => c.id !== companies[0].id), companies.slice(1));
      await page.reload();
      await expectRows(external);
      await openButton(0).click();
      assert.equal(await address.inputValue(), updated);
    });
    await btn(card, "Отмена").click();
    await hidden(card);
  }

  async function archiveAndRestore() {
    const active = external.filter(i => i !== 3);
    for (const move of [true, false]) {
      const before = (await read()).value.companies;
      const label = move ? "В архив выбранные (1)" : "Восстановить выбранные (1)";
      const confirm = dialog(move ? "Перенести выбранные карточки в архив?" : "Восстановить выбранные карточки?");
      await check(tick(3), "выбрать одну карточку для перемещения", async () => {
        await counts(move ? 7 : 2, 1);
        assert.equal(await tick(3).isChecked(), true);
      });
      const ask = () => check(btn(registry, label), "проверить имя и число компаний перед подтверждением", async () => {
        await confirm.getByText("Выбрано: 1. " + name(3), { exact: false }).waitFor();
        assert.deepEqual((await read()).value.companies, before);
      });
      await ask();
      await check(btn(confirm, "Отмена"), "отменить перенос без записи и потери выбора", async () => {
        await hidden(confirm);
        assert.equal(await tick(3).isChecked(), true);
        assert.deepEqual((await read()).value.companies, before);
      });
      await ask();
      await check(btn(confirm, "Подтвердить"), "сверить перемещение по ID и состояние обеих групп после перезагрузки", async () => {
        await hidden(confirm);
        const after = (await read()).value.companies;
        const rest = list => list.filter(c => c.id !== companies[3].id);
        assert.deepEqual(rest(after), rest(before));
        assert.equal(after.find(c => c.id === companies[3].id).archived, move);
        assert.equal(after.length, before.length);
        await page.reload();
        await expectRows(move ? active : external);
        await archive.click();
        await expectRows(move ? [9, 3] : [9]);
      });
    }
  }

  async function createBranch() {
    const before = (await read()).value.companies;
    const branch = "Филиал тестовый";
    await add.click();
    await card.getByLabel("Полное название *", { exact: true }).fill(branch);
    await card.getByLabel("ИНН", { exact: true }).fill(companies[0].inn);
    const branchCode = card.getByLabel("КПП", { exact: true });
    const branchCodeKey = await branchCode.evaluate(e => window.qaTarget(e));
    await branchCode.fill("771009999");
    const type = card.getByLabel("Тип регистрации");
    await check(type, "выбрать регистрацию филиала и сохранить введённые реквизиты", async () => {
      assert.equal(await type.inputValue(), "branch");
      assert.equal(await card.getByLabel("ИНН", { exact: true }).inputValue(), companies[0].inn);
      assert.equal(await card.getByLabel("КПП", { exact: true }).inputValue(), "771009999");
    }, choose("branch"));
    await check(btn(card, "Сохранить компанию"), "создать отдельный филиал с тем же ИНН и другим КПП, проверить повторный поиск", async () => {
      await hidden(card);
      const after = (await read()).value.companies;
      const created = after.find(c => c.name === branch);
      assert.equal(created?.legalType, "branch");
      assert.equal(created.inn, companies[0].inn);
      assert.equal(created.kpp, "771009999");
      const { width, height } = page.viewportSize();
      results.push([...branchCodeKey, "сохранить КПП филиала и проверить его в записи с тем же ИНН", width, height]);
      assert.ok(created.id && !before.some(c => c.id === created.id));
      assert.deepEqual(after.filter(c => c.id !== created.id), before);
      await page.reload();
      await btn(table, branch).waitFor();
      await search.fill(companies[0].inn);
      await rows.nth(2).waitFor({ state: "detached" });
      assert.deepEqual(await rows.locator(".sticky-cell strong").allTextContents(), [name(0), branch]);
    });
  }


  // Extra stages are independent. Reset the isolated directory and records
  // before each stage, including after a failure or a transfer to another tool.
  const drafts = "sbk-tools:records:contract-experience";
  const widthsKey = "sbk-registry-widths-counterparties-v1";
  const field = (root, label) => root.getByLabel(label, { exact: true });
  const save = btn(card, "Сохранить компанию");
  const saveCopy = async (label, i, verify) => {
    const before = (await read()).value.companies;
    const id = companies[i].id;
    const rest = list => list.filter(c => c.id !== id);
    await check(save, label, async () => {
      await hidden(card);
      const after = (await read()).value.companies;
      assert.deepEqual(rest(after), rest(before));
      assert.equal(after.length, before.length);
      const saved = after.find(c => c.id === id);
      verify(saved);
      await page.reload();
      await expectRows(external);
      assert.deepEqual((await read()).value.companies.find(c => c.id === id), saved);
    });
  };
  async function seed(list = companies, withContract = false) {
    await page.evaluate(async ({ key, list, withContract, drafts, widthsKey }) => {
      const records = [];
      if (withContract) {
        const { emptyContract } = await import("/src/modules/contracts/types.ts");
        const payload = {
          ...emptyContract(), number: "QA-741", date: "2026-03-15", amount: 100000,
          customer: list[3].name, customerCompanyId: list[3].id,
          performingLegalEntity: list[7].name, performingLegalEntityId: list[7].id,
        };
        records.push({ id: "qa-contract", title: "QA-741", payload, archived: false,
          updatedAt: list[0].updatedAt, createdAt: list[0].createdAt });
      }
      localStorage.setItem("sbk-tools:last-tool", "counterparties");
      localStorage.setItem(key, JSON.stringify({ value: { schemaVersion: 3, companies: list }, savedAt: new Date().toISOString() }));
      localStorage.setItem(drafts, JSON.stringify(records));
      localStorage.removeItem(widthsKey);
    }, { key, list, withContract, drafts, widthsKey });
    await page.reload();
    await expectRows(external);
    assert.equal(await page.locator(".workspace-access-chip strong").innerText(), mode);
  }

  async function emptyAndRetry() {
    const before = await digest();
    await page.evaluate(({ key, drafts }) => {
      localStorage.removeItem(key);
      localStorage.removeItem(drafts);
    }, { key, drafts });
    const output = btn(registry, "Выгрузить в Excel");
    for (let n = 0; n < 2; n++) {
      await page.reload();
      await registry.getByText("Справочник пока пуст", { exact: true }).waitFor();
      await counts(0, 0);
      assert.equal(await rows.count(), 0);
      assert.equal(await add.isEnabled(), editor);
      assert.equal(await output.isDisabled(), true);
      assert.deepEqual(await digest(), [null, null]);
    }
    await page.evaluate(k => localStorage.setItem(k, '{"value":{"companies":null}}'), key);
    await page.reload();
    const warning = registry.getByRole("alert");
    await warning.getByText("Не удалось прочитать справочник.", { exact: true }).waitFor();
    assert.equal(await add.isDisabled(), true);
    assert.equal(await output.isDisabled(), true);
    assert.equal(await rows.count(), 0);
    assert.equal((await digest())[0], '{"value":{"companies":null}}');
    await page.evaluate(({ key, drafts, before }) => {
      localStorage.setItem(key, before[0]);
      localStorage.setItem(drafts, before[1]);
    }, { key, drafts, before });
    await check(btn(registry, "Повторить чтение"), "восстановить список после ошибки чтения и проверить права", async () => {
      await hidden(warning);
      await expectRows(external);
      await counts(7, 0);
      assert.equal(await add.isEnabled(), editor);
      assert.equal(await output.isEnabled(), true);
      await page.reload();
      await expectRows(external);
      assert.deepEqual(await digest(), before);
    });
  }

  async function pageSizes() {
    const large = Array.from({ length: 205 }, (_, i) => ({
      ...companies[0], id: "list-" + i, inn: String(1000000000 + i),
      name: "Проверка " + String(i + 1).padStart(3, "0"),
    }));
    await page.evaluate(({ key, large }) => {
      localStorage.setItem(key, JSON.stringify({ value: { schemaVersion: 3, companies: large }, savedAt: new Date().toISOString() }));
    }, { key, large });
    await page.reload();
    await rows.nth(24).waitFor();
    const buttons = label => btn(registry, label);
    const before = await digest();
    const available = await sizes.locator("option").evaluateAll(options => options.map(o => Number(o.value)));
    assert.deepEqual(available, [2, 10, 25, 50, 100]);
    // The existing 2-row test already covers first/middle/last and return.
    for (const size of available.filter(v => v !== 2)) {
      const total = Math.ceil(large.length / size);
      const verify = async n => {
        await registry.getByText(n + " из " + total, { exact: true }).waitFor();
        await counts(large.length, 0);
        const expected = large.slice((n - 1) * size, n * size).map(c => c.name);
        assert.deepEqual(await rows.locator(".sticky-cell strong").allTextContents(), expected);
        assert.equal(await buttons("Назад").isDisabled(), n === 1);
        assert.equal(await buttons("Далее").isDisabled(), n === total);
      };
      await check(sizes, "показать первые " + size + " из 205, сверить все имена", () => verify(1), choose(String(size)));
      for (let n = 2; n <= total; n++) {
        await check(buttons("Далее"), "сверить каждую строку страницы " + n + " из " + total, () => verify(n));
      }
      await check(buttons("Назад"), "вернуться с последней страницы без смещения строк", () => verify(total - 1));
    }
    assert.deepEqual(await digest(), before);
  }

  async function columnWidths() {
    const before = await digest();
    const grips = table.getByRole("separator");
    const keys = ["name", "details", "decisionMakers", "authorizedSigners", "contacts", "relations"];
    const values = () => grips.evaluateAll(list => list.map(el => Number(el.getAttribute("aria-valuenow"))));
    const saved = () => page.evaluate(k => JSON.parse(localStorage.getItem(k)), widthsKey);
    const baseline = await values();
    assert.equal(baseline.length, 6);
    const widths = {};
    for (const [i, id] of keys.entries()) {
      const grip = grips.nth(i);
      await grip.evaluate(g => g.scrollIntoView({ block: "nearest", inline: "center" }));
      await grip.hover();
      const bounds = await grip.boundingBox();
      const x = Math.floor(bounds.x + bounds.width / 2), y = Math.floor(bounds.y + bounds.height / 2);
      const width = Number(await grip.getAttribute("aria-valuenow"));
      await page.mouse.move(x, y);
      await page.mouse.down();
      try {
        await page.mouse.move(x + 24, y, { steps: 4 });
        assert.deepEqual((await saved()) || {}, widths, "Запись ширины до отпускания кнопки");
      } finally { await page.mouse.up(); }
      widths[id] = width + 24;
      assert.deepEqual(await saved(), widths);
      assert.equal((await values())[i], widths[id]);
      assert.equal(await table.locator("col").nth(i + 1).evaluate(c => c.style.width), widths[id] + "px");
    }
    await page.reload();
    await expectRows(external);
    assert.deepEqual(await values(), Object.values(widths));
    const reset = btn(registry, "Сбросить ширину");
    await check(reset, "сбросить все шесть ширин и проверить повторный запуск списка", async () => {
      await hidden(reset);
      assert.deepEqual(await saved(), {});
      assert.deepEqual(await values(), baseline);
      await page.reload();
      await expectRows(external);
      assert.deepEqual(await values(), baseline);
      assert.deepEqual(await digest(), before);
    });
  }

  async function scrollAndCopy() {
    const before = await digest();
    const scroll = registry.getByRole("region", { name: "Список контрагентов" });
    try {
      await page.setViewportSize({ width: 1000, height: 610 });
      await scroll.focus();
      assert.equal(await scroll.evaluate(el => el === document.activeElement), true);
      await scroll.hover();
      await page.mouse.wheel(2200, 2200);
      await page.waitForFunction(() => {
        const s = document.querySelector(".counterparties-tool .table-scroll");
        return s.scrollLeft > 0 && s.scrollTop > 0;
      });
      await page.mouse.wheel(-2200, -2200);
      await page.waitForFunction(() => {
        const s = document.querySelector(".counterparties-tool .table-scroll");
        return s.scrollLeft === 0 && s.scrollTop === 0;
      });
      const first = btn(table, name(0));
      await first.hover();
      assert.equal(await first.evaluate(el => el.matches(":hover")), true);
      await first.focus();
      await page.keyboard.press("Shift+Tab");
      assert.equal(await tick(0).evaluate(el => el === document.activeElement), true);
      await page.keyboard.press("Tab");
      assert.equal(await first.evaluate(el => el === document.activeElement), true);
      // Use the browser's own copy and paste events with an isolated clipboard.
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: "http://127.0.0.1:1428" });
      await page.evaluate(() => navigator.clipboard.writeText("qa-clipboard-empty"));
      const details = rows.first().locator("td").nth(2);
      await details.evaluate((el, inn) => {
        const target = Array.from(el.childNodes).find(n => n.nodeType === Node.TEXT_NODE && n.data.includes(inn));
        const start = target.data.indexOf(inn);
        const range = document.createRange();
        range.setStart(target, start);
        range.setEnd(target, start + inn.length);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
      }, companies[0].inn);
      await page.keyboard.press("ControlOrMeta+c");
      const copy = await page.evaluate(() => navigator.clipboard.readText());
      assert.equal(copy, companies[0].inn);
      await check(search, "вставить скопированный ИНН, проверить единственную строку", async () => {
        await expectRows([0]);
        assert.ok((await search.inputValue()).includes(companies[0].inn));
        assert.deepEqual(await digest(), before);
      }, async input => {
        await input.focus();
        await page.keyboard.press("ControlOrMeta+v");
      });
    } finally { await page.setViewportSize({ width: 1366, height: 768 }); }
  }

  async function historyAfterSort() {
    // The browser's history adapter normally returns []. Supply snapshots by ID,
    // leaving the real history dialog and save/restore handlers in place.
    const before = await digest();
    await page.evaluate(list => {
      window.qaCompanyHistory = Object.fromEntries(list.map((c, i) => ["company:" + c.id, [{
        id: i + 1, action: "updated", createdAt: c.updatedAt,
        snapshot: { ...c, address: "Адрес версии " + i },
      }]]));
    }, companies);
    const order = [...filtered].reverse();
    await search.fill("Подборка");
    await expectRows(filtered);
    await table.locator(".sortable-header").first().press("Enter");
    await expectRows(order);
    const loadHistory = async (parent, i) => {
      const title = "История изменений: " + name(i);
      const history = dialog(title);
      const restore = btn(history, "Восстановить это состояние");
      await check(btn(parent, title), "сопоставить адрес версии с выбранной строкой и проверить права", async () => {
        await history.locator("tbody tr").waitFor();
        assert.deepEqual(await history.locator("tbody tr > *").allTextContents(), ["Адрес", "Адрес версии " + i, companies[i].address]);
        assert.equal(await restore.isEnabled(), editor);
        assert.equal(await history.locator(".history-entry-list button[aria-pressed=true]").count(), 1);
      });
      return { history, restore, close: btn(history, "Закрыть окно «" + title + "»") };
    };
    for (const [pos, i] of [[0, 6], [2, 3], [4, 0]]) {
      const { history, close } = await loadHistory(rows.nth(pos), i);
      await check(close, "закрыть историю и сверить исходную строку, фильтр и порядок", async () => {
        await hidden(history);
        await expectRows(order);
        assert.equal(await search.inputValue(), "Подборка");
        assert.equal(await rows.nth(pos).locator(".sticky-cell strong").innerText(), name(i));
        assert.deepEqual(await digest(), before);
      });
    }
    assert.deepEqual(await digest(), before);
    if (!editor) {
      const active = await openCard(3, openButton(3));
      const { history, close } = await loadHistory(active, 3);
      await history.getByText(/Просмотр истории доступен/).waitFor();
      await check(close, "закрыть историю, сохранив просмотр выбранной компании", async () => {
        await hidden(history);
        await active.waitFor();
        assert.ok((await active.innerText()).includes(companies[3].address));
        assert.deepEqual(await digest(), before);
      });
      return;
    }
    const { restore } = await loadHistory(rows.nth(2), 3);
    const confirm = dialog("Вернуть сохранённое состояние?");
    await check(restore, "показать подтверждение до записи прежней версии", async () => {
      await confirm.waitFor();
      assert.deepEqual(await digest(), before);
    });
    await check(btn(confirm, "Отмена"), "оставить текущую версию и выбор", async () => {
      await hidden(confirm);
      await restore.waitFor();
      assert.deepEqual(await digest(), before);
    });
    await restore.click();
    await check(btn(confirm, "Восстановить"), "вернуть прежний адрес только выбранной компании и перечитать карточку", async () => {
      await hidden(confirm);
      const saved = (await read()).value.companies;
      assert.deepEqual(saved.filter(c => c.id !== companies[3].id), companies.filter((_, i) => i !== 3));
      assert.equal(saved.find(c => c.id === companies[3].id).address, "Адрес версии 3");
      await page.reload();
      await expectRows(external);
      await openButton(3).click();
      assert.equal(await field(card, "Адрес").inputValue(), "Адрес версии 3");
    });
  }

  const expand = async title => {
    const toggle = btn(card, "Раскрыть: " + title);
    const block = card.locator(".collapsible-editor-block").filter({ has: btn(page, "Свернуть: " + title) });
    await check(toggle, "показать поля выбранного блока", () => block.locator(".collapsible-editor-content").waitFor());
  };
  const contactBlocks = card.locator(".collapsible-editor-block").filter({ has: page.locator('input[type="email"]') });
  const primary = root => field(root, "Основной контакт");
  async function contactsAndLinks() {
    const who = "Тестовый контакт П. П.", position = "Координатор", note = "Звонок «по заявке» № 7";
    const second = "Второй контакт";
    const active = await openCard(3, openButton(3));
    if (!editor) {
      const labels = await active.locator(".registry-read-fields dd").allTextContents();
      for (const value of [who, position, note, second, name(6), "Иная связь"]) assert.ok(labels.includes(value));
      const blocks = active.locator(".registry-read-fields");
      assert.ok((await blocks.filter({ hasText: who }).innerText()).includes("Нет"));
      assert.ok((await blocks.filter({ hasText: second }).innerText()).includes("Да"));
      for (const label of ["Удалить связь", "Добавить связь", "Добавить ЛПР", "Удалить ЛПР"]) assert.equal(await btn(active, label).count(), 0);
      return;
    }
    const first = contactBlocks.nth(0), last = contactBlocks.nth(1);
    await expand(companies[3].decisionMakers[0].fullName);
    for (const [label, value] of [["ФИО", who], ["Должность", position], ["Примечание", note]]) {
      await check(field(first, label), "проверить значение контакта и состояние формы", async () => {
        assert.equal(await field(first, label).inputValue(), value);
        await card.getByText("Есть несохранённые изменения", { exact: true }).waitFor();
      }, fill(value));
    }
    await check(btn(card, "Добавить ЛПР"), "добавить незаполненный второй контакт", async () => {
      assert.equal(await field(last, "ФИО").inputValue(), "");
      assert.equal(await primary(last).isChecked(), false);
      assert.equal(await primary(first).isChecked(), true);
    });
    await field(last, "ФИО").fill(second);
    await check(primary(last), "назначить второго основным, снять признак с первого", async () => {
      assert.equal(await primary(last).isChecked(), true);
      assert.equal(await primary(first).isChecked(), false);
    });
    await expand(name(0));
    const relation = field(card, "Связанная компания");
    await check(btn(card, "Удалить связь"), "убрать связь с прежним контрагентом", async () => {
      await card.getByText("Связи не указаны.", { exact: true }).waitFor();
      assert.equal(await relation.count(), 0);
    });
    await check(btn(card, "Добавить связь"), "проверить исключение самой компании и закрытых записей", async () => {
      const ids = await relation.locator("option").evaluateAll(options => options.filter(o => !o.disabled).map(o => o.value));
      for (const i of [3, 9, 10]) assert.ok(!ids.includes(companies[i].id));
      assert.ok(ids.includes(companies[6].id));
    });
    await check(relation, "переназначить связь по идентификатору", async () => {
      assert.equal(await relation.inputValue(), companies[6].id);
      await btn(card, "Свернуть: " + name(6)).waitFor();
    }, choose(companies[6].id));
    await field(card, "Тип связи").selectOption("Иная связь");
    await saveCopy("сохранить состав ЛПР и новую связь, проверить ID после перезагрузки", 3, saved => {
      assert.deepEqual(saved.decisionMakers[0], { ...companies[3].decisionMakers[0], fullName: who, position, notes: note, isPrimary: false });
      assert.equal(saved.decisionMakers.length, 2);
      assert.equal(saved.decisionMakers[1].fullName, second);
      assert.equal(saved.decisionMakers[1].isPrimary, true);
      assert.equal(saved.affiliations.length, 1);
      assert.equal(saved.affiliations[0].targetCompanyId, companies[6].id);
      assert.equal(saved.affiliations[0].type, "Иная связь");
    });
    await openButton(3).click();
    await expand(name(6));
    assert.equal(await relation.inputValue(), companies[6].id);
    await expand(who);
    assert.equal(await field(first, "Должность").inputValue(), position);
    assert.equal(await field(first, "Примечание").inputValue(), note);
    assert.equal(await primary(first).isChecked(), false);
    await expand(second);
    assert.equal(await primary(last).isChecked(), true);
    const keeper = (await read()).value.companies.find(c => c.id === companies[3].id).decisionMakers[1];
    await check(btn(first, "Удалить ЛПР"), "убрать только первого контакта и сохранить основного", async () => {
      assert.equal(await contactBlocks.count(), 1);
      assert.equal(await field(first, "ФИО").inputValue(), second);
      assert.equal(await primary(first).isChecked(), true);
    });
    await saveCopy("проверить отсутствие удалённого ЛПР и ID основного", 3, saved => assert.deepEqual(saved.decisionMakers, [keeper]));
  }

  async function licenseDates() {
    const active = await openCard(2, openButton(2));
    const before = await digest();
    if (!editor) {
      const texts = await active.locator(".registry-read-document dd").allTextContents();
      for (const item of ["Лицензия", "28.02.2028", "01.03.2028"]) assert.ok(texts.includes(item));
      assert.equal(await active.getByText("Проверить лицензию для закупки").count(), 0);
      return;
    }
    const summary = card.getByText("Проверить лицензию для закупки", { exact: true });
    const panel = card.locator("details").filter({ hasText: "Проверить лицензию для закупки" });
    const message = panel.getByRole("status");
    await check(summary, "раскрыть условия лицензии и проверить подсказку", async () => {
      assert.match(await message.innerText(), /Укажите область действия/);
    });
    const scope = field(panel, "Область действия"), clauses = field(panel, "Нужные пункты через запятую");
    await scope.fill("  ПрОеКт  ");
    await clauses.fill("1, 3");
    for (const [date, eligible] of [["2028-02-27", false], ["2028-02-28", true], ["2028-02-29", true], ["2028-03-01", true], ["2028-03-02", false]]) {
      await check(field(panel, "Контрольная дата"), "проверить действие лицензии на " + date, async () => {
        assert.match(await message.innerText(), eligible ? /^Подходит/ : /^Нет совпадения/);
      }, fill(date));
    }
    await field(panel, "Контрольная дата").fill("2028-02-29");
    await check(clauses, "отклонить пункт вне лицензии", async () => assert.match(await message.innerText(), /^Нет совпадения/), fill("1, 5"));
    await clauses.fill("1");
    assert.match(await message.innerText(), /^Подходит/);
    await check(scope, "отклонить чужую область лицензии", async () => assert.match(await message.innerText(), /^Нет совпадения/), fill("Производство"));
    await btn(card, "Отмена").click();
    await hidden(card);
    assert.deepEqual(await digest(), before);
  }

  async function paymentLink() {
    const before = await digest();
    const active = await openCard(3, openButton(3));
    const links = active.locator(".company-payment-links");
    const payment = btn(links, "Договор QA-741");
    await check(links.locator("summary"), "проверить единственную ссылку на договор этой компании", async () => {
      await payment.waitFor();
      assert.equal(await links.getByRole("button").count(), 1);
      assert.equal(await payment.isEnabled(), true);
    });
    if (editor) {
      const address = field(card, "Адрес");
      await check(address, "заблокировать переход к оплатам до сохранения или отмены", async () => {
        assert.equal(await payment.isDisabled(), true);
        assert.equal(await address.inputValue(), "Несохранённый адрес");
        assert.deepEqual(await digest(), before);
      }, fill("Несохранённый адрес"));
      await address.fill(companies[3].address);
      assert.equal(await payment.isEnabled(), true);
    }
    await check(payment, "перейти к этапам именно указанного договора и заказчика", async () => {
      await hidden(active);
      const heading = page.locator(".pc-detail-view h2").first();
      await heading.waitFor();
      const text = await heading.innerText();
      assert.ok(text.includes("QA-741") && text.includes(name(3)), text);
      assert.deepEqual(await digest(), before);
    });
  }

  async function switchRole() {
    const before = await digest();
    const active = await openCard(0, openButton(0));
    const address = field(card, "Адрес");
    const draft = "Правка до смены роли";
    if (editor) await address.fill(draft);
    for (const writable of [!editor, editor]) {
      await page.evaluate(value => {
        window.qaCompanyEditor = value;
        window.dispatchEvent(new Event("focus"));
      }, writable);
      const role = writable ? "Режим редактора" : "Режим просмотра";
      await page.locator(".workspace-access-chip strong").filter({ hasText: role }).waitFor();
      await active.waitFor();
      if (editor) {
        assert.equal(await address.inputValue(), draft);
        assert.equal(await address.isEnabled(), writable);
        assert.equal(await save.isEnabled(), writable);
        if (!writable) await active.getByText(/Редактирование недоступно/).waitFor();
      } else {
        assert.equal(await btn(active, "Сохранить компанию").count(), 0);
        assert.equal(await active.locator("input:enabled,textarea:enabled,select:enabled").count(), 0);
      }
      assert.deepEqual(await digest(), before);
    }
    if (!editor) {
      await btn(active, "Закрыть просмотр").click();
      await hidden(active);
      assert.equal(await add.isDisabled(), true);
    } else {
      await saveCopy("сохранить прежний ввод после возврата прав", 0, c => assert.equal(c.address, draft));
    }
  }

  async function globalSearch() {
    const before = await digest();
    const global = page.locator(".global-search");
    await btn(page, "Глобальный поиск").click();
    await global.locator("select").first().selectOption("counterparties");
    await global.locator("select").nth(1).selectOption("inn");
    const input = global.locator("input").first();
    const results = global.locator(".search-result");
    await check(input, "найти внутреннюю компанию по полному ИНН", async () => {
      await results.getByText(name(7), { exact: true }).waitFor();
      assert.equal(await results.count(), 1);
    }, fill(companies[7].inn));
    await check(results, "перейти из поиска к внутренней карточке с тем же ИНН", async () => {
      await hidden(global);
      const active = editor ? card : dialog("Просмотр: " + name(7));
      await active.waitFor();
      assert.equal(await active.locator("header h2").first().innerText(), name(7));
      if (editor) assert.equal(await field(active, "ИНН").inputValue(), companies[7].inn);
      else assert.ok((await active.innerText()).includes(companies[7].inn));
      await check(btn(active, editor ? "Отмена" : "Закрыть просмотр"), "вернуться к обеим внутренним компаниям без изменения данных", async () => {
        await hidden(active);
        await expectRows(internal);
        assert.equal(await btn(registry, "Внутренние").getAttribute("aria-pressed"), "true");
        assert.deepEqual(await digest(), before);
      });
    });
  }

  const pane = page.locator(".workspace-chat-pane");
  const composer = field(pane, "Сообщение для ИИ");
  const menu = pane.locator(".iw-chat-tools");
  const localModel = { model: "qwen3:4b", endpoint: "http://127.0.0.1:11434", scope: "local", protocol: "ollama" };

  // Temporarily supply in-memory replies at the desktop IPC boundary only.
  // Never invoke a worker or model. Remove the shim before reading or saving records.
  async function withModelFixture(fields, action) {
    await page.evaluate(async ({ preset, fields }) => {
      const { getWorkspaceInfo } = await import("/src/lib/storage.ts");
      const workspace = await getWorkspaceInfo();
      if ("__TAURI_INTERNALS__" in window) throw new Error("Проверка разрешена только в браузере");
      window.qaCompanyModel = [];
      window.__TAURI_INTERNALS__ = {
        transformCallback: () => 1, unregisterCallback: () => {},
        async invoke(cmd, args) {
          if (cmd === "workspace_info") return workspace;
          window.qaCompanyModel.push(cmd);
          if (!args?.profile || args.apiKey || Object.entries(preset).some(([k, v]) => args.profile[k] !== v)) {
            throw new Error("Неожиданный профиль имитации");
          }
          if (!fields && cmd === "test_intelligence_connection") return { models: [preset.model], message: "Тест" };
          if (!fields && cmd === "run_intelligence_chat" && args.turns.length === 1 &&
            args.turns[0].content === "Проверка связи. Ответь только словом ОК.") return { text: "ОК", truncated: false };
          if (fields && cmd === "run_intelligence_analysis" && Object.values(fields).every(value => args.prompt.includes(value))) {
            const items = [{ destination: "counterparties", title: fields.name, fields }];
            return { text: JSON.stringify({ items }), model: preset.model };
          }
          throw new Error("Запрос за пределами изолированной проверки");
        },
      };
    }, { preset: localModel, fields });
    try {
      await action();
      assert.deepEqual(await page.evaluate(() => window.qaCompanyModel), fields
        ? ["run_intelligence_analysis"] : ["test_intelligence_connection", "run_intelligence_chat"]);
    } finally { await page.evaluate(() => { delete window.__TAURI_INTERNALS__; }); }
  }

  async function openFixtureChat(message) {
    const settings = pane.locator(".iw-connection-editor");
    await page.locator(".topbar .workspace-chat-button").click();
    await check(composer, "сохранить введённый текст в поле чата без отправки", async () => {
      assert.equal(await composer.inputValue(), message);
      assert.equal(await btn(pane, "Отправить").isEnabled(), true);
      assert.equal(await pane.locator(".iw-chat-exchange").count(), 0);
    }, fill(message));
    await composer.press("Enter");
    await settings.waitFor();
    await check(btn(pane, "Qwen через Ollama"), "сверить модель, протокол и адрес локального профиля", async () => {
      assert.equal(await pane.locator("#iw-model").inputValue(), localModel.model);
      assert.equal(await pane.locator("#iw-endpoint").inputValue(), localModel.endpoint);
      assert.equal(await field(pane, "Где работает модель").inputValue(), localModel.scope);
      assert.equal(await field(pane, "Протокол подключения").inputValue(), localModel.protocol);
      assert.equal(await pane.locator(".iw-model-connected").count(), 0);
    });
    const profiles = () => page.evaluate(() => JSON.parse(localStorage.getItem("sbk-intelligence-connections-v1") || "[]"));
    const previous = await profiles();
    await check(btn(pane, "Сохранить подключение"), "перечитать профиль без ключа и содержимого чата", async () => {
      const list = await profiles();
      const id = await field(pane, "Сохранённые подключения").inputValue();
      const saved = list.filter(entry => entry.id === id);
      assert.equal(saved.length, 1);
      assert.deepEqual(list.filter(entry => entry.id !== id), previous.filter(entry => entry.id !== id));
      for (const [k, v] of Object.entries(localModel)) assert.equal(saved[0][k], v);
      assert.equal(saved[0].name, "Qwen через Ollama");
      assert.ok(!("apiKey" in saved[0]) && !JSON.stringify(saved[0]).includes(message.split("\n")[0]));
      await pane.locator(".iw-connection-message").filter({ hasText: "Подключение сохранено" }).waitFor();
    });
    await withModelFixture(null, () => check(btn(pane, "Проверить подключение"), "сверить каталог и один пробный ответ имитации без сообщения пользователя", async () => {
      await pane.locator(".iw-model-connected").waitFor();
      assert.equal(await field(pane, "Доступные модели").inputValue(), localModel.model);
      assert.deepEqual(await page.evaluate(() => window.qaCompanyModel), ["test_intelligence_connection", "run_intelligence_chat"]);
    }));
    await check(btn(pane, "Перейти в чат"), "вернуть прежний черновик после настройки имитации", async () => {
      await hidden(settings);
      await composer.waitFor();
      assert.equal(await composer.inputValue(), message);
      assert.equal(await pane.locator(".iw-chat-exchange").count(), 0);
    });
    await check(menu.locator("summary"), "раскрыть команды поиска и подготовки контрагентов", async () => {
      assert.equal(await menu.evaluate(details => details.open), true);
      await btn(menu, "Поиск по реестрам").waitFor();
      await btn(menu, "Подготовить карточки контрагентов").waitFor();
      assert.equal(await btn(menu, "Поиск по реестрам").isEnabled(), true);
    });
  }

  async function excerptToDraft() {
    const before = await digest();
    const question = "Тестовый вопрос";
    await openFixtureChat(question);
    const global = page.locator(".global-search");
    await check(btn(menu, "Поиск по реестрам"), "открыть локальный поиск с текстом из чата и скрыть меню", async () => {
      await global.waitFor();
      assert.equal(await menu.evaluate(details => details.open), false);
      assert.equal(await global.locator("input").first().inputValue(), question);
      await global.getByText(/В черновик попадёт только выбранный фрагмент/).waitFor();
    });
    await global.locator("select").first().selectOption("counterparties");
    await global.locator("select").nth(1).selectOption("inn");
    await global.locator("input").first().fill(companies[0].inn);
    await check(btn(global, "Вставить в чат фрагмент «" + name(0) + "»"), "добавить найденную компанию только в локальный черновик чата", async () => {
      await hidden(global);
      const text = await composer.inputValue();
      assert.ok(text.includes(question) && text.includes("Контрагенты · " + name(0)));
      assert.ok(text.includes(companies[0].inn) && !text.includes(companies[1].inn));
      assert.equal(await pane.locator(".iw-chat-exchange").count(), 0);
      assert.deepEqual(await digest(), before);
    });
  }

  async function draftToCompany() {
    const before = await digest();
    const fields = { name: "ООО «Тестовые системы»", inn: "0123456789", kpp: "770001001" };
    const source = "Полное наименование: " + fields.name + "\nИНН: " + fields.inn + "\nКПП: " + fields.kpp;
    await openFixtureChat(source);
    const task = pane.locator(".iw-chat-task");
    const result = task.locator('.iw-card[data-destination="counterparties"]');
    const transfer = btn(result, "Открыть черновик: Контрагенты");
    await withModelFixture(fields, () => check(btn(menu, "Подготовить карточки контрагентов"), "сверить единственный результат имитации с источником и правами пользователя", async () => {
      await result.waitFor();
      await hidden(task.locator(".iw-audit-progress"));
      await result.locator(".iw-review-secondary").waitFor({ state: "attached" });
      assert.equal(await task.locator(".iw-card").count(), 1);
      for (const [key, value] of Object.entries(fields)) {
        assert.equal(await result.locator('[id$="-' + key + '"]:is(input,textarea)').inputValue(), value);
      }
      assert.equal(await result.locator('.iw-field-heading input:checked').count(), 3);
      assert.equal(await transfer.isEnabled(), editor);
      assert.equal(await card.count(), 0);
      assert.deepEqual(await digest(), before);
    }));
    if (!editor) {
      await task.getByText(/В режиме просмотра можно проверить данные/).waitFor();
      assert.equal(await transfer.isDisabled(), true);
      assert.deepEqual(await digest(), before);
      return;
    }
    await check(transfer, "открыть несохранённую карточку с названием, ИНН и КПП из чата", async () => {
      await card.waitFor();
      assert.equal(await field(card, "Полное название *").inputValue(), fields.name);
      assert.equal(await field(card, "ИНН").inputValue(), fields.inn);
      assert.equal(await field(card, "КПП").inputValue(), fields.kpp);
      await card.getByText("Есть несохранённые изменения", { exact: true }).waitFor();
      assert.deepEqual(await digest(), before);
    });
    const cancel = dialog("Закрыть без сохранения?");
    await check(btn(card, "Отмена"), "предупредить о потере черновика из чата", async () => {
      await cancel.waitFor();
      assert.deepEqual(await digest(), before);
    });
    await check(btn(cancel, "Отмена"), "сохранить черновик открытым без записи", async () => {
      await hidden(cancel);
      assert.equal(await field(card, "ИНН").inputValue(), fields.inn);
      assert.deepEqual(await digest(), before);
    });
    await check(save, "создать ровно одну компанию после явного сохранения и перечитать её по ИНН", async () => {
      await hidden(card);
      const after = (await read()).value.companies;
      const added = after.filter(c => c.inn === fields.inn);
      assert.equal(added.length, 1);
      assert.equal(added[0].name, fields.name);
      assert.equal(added[0].kpp, fields.kpp);
      assert.deepEqual(after.filter(c => c.id !== added[0].id), companies);
      await page.reload();
      await btn(table, fields.name).waitFor();
      await search.fill(fields.inn);
      await rows.nth(1).waitFor({ state: "detached" });
      assert.deepEqual(await rows.locator(".sticky-cell strong").allTextContents(), [fields.name]);
      await check(btn(table, fields.name), "повторно открыть компанию из чата и сверить реквизиты", async () => {
        assert.equal(await field(card, "КПП").inputValue(), fields.kpp);
        assert.equal(await field(card, "ИНН").inputValue(), fields.inn);
        assert.deepEqual((await read()).value.companies, after);
      });
    });
  }

  function file(name, hash = "b") {
    return { fileName: name, relativePath: "attachments/contract-experience/qa/" + name,
      mimeType: "application/pdf", sha256: hash.repeat(64), sizeBytes: 8192 };
  }
  async function fileAdapter(picks, available) {
    await page.evaluate(({ picks, available }) => {
      window.qaCompanyFiles = { picks, copies: [], opened: [], meta: available };
    }, { picks, available });
  }
  const pickedFiles = () => page.evaluate(() => window.qaCompanyFiles);
  const openFile = (target, item) => check(target, "проверить путь запроса на открытие вложения", async () => {
    const { opened } = await pickedFiles();
    assert.equal(opened.length, 1);
    assert.ok(opened[0].endsWith("/" + item.relativePath));
  });

  async function signers() {
    const initial = file("Доверенность.pdf");
    const replacement = file("Доверенность-2.pdf", "c");
    await fileAdapter([[replacement.fileName]], { [replacement.fileName]: replacement });
    await btn(registry, "Внутренние").click();
    await expectRows(internal);
    const active = await openCard(7, openButton(7));
    if (!editor) {
      await openFile(btn(active, "Открыть " + initial.fileName), initial);
      assert.equal(await btn(active, "Удалить подписанта").count(), 0);
      assert.equal(await btn(active, "Заменить доверенность").count(), 0);
      return;
    }
    const signer = companies[7].authorizedSigners[0];
    await expand(signer.fullName);
    await openFile(btn(active, "Открыть"), initial);
    await check(btn(card, "Заменить доверенность"), "обновить имя файла по данным тестового адаптера", async () => {
      await card.locator(".document-file").getByText(/Доверенность-2\.pdf/).waitFor();
      assert.deepEqual((await pickedFiles()).copies, [replacement.fileName]);
    });
    await saveCopy("сохранить замену доверенности того же подписанта", 7, c => {
      assert.deepEqual(c.authorizedSigners, [{ ...signer, document: replacement }]);
    });
    await btn(registry, "Внутренние").click();
    await expectRows(internal);
    await openButton(7).click();
    await expand(signer.fullName);
    await card.locator(".document-file").getByText(/Доверенность-2\.pdf/).waitFor();
    await check(btn(card, "Удалить подписанта"), "убрать единственного подписанта", async () => {
      await card.getByText("Подписанты по доверенности не указаны.", { exact: true }).waitFor();
    });
    await saveCopy("перечитать пустой список подписантов", 7, c => assert.deepEqual(c.authorizedSigners, []));
  }

  async function documentCommands() {
    const active = await openCard(2, openButton(2));
    const license = file("Лицензия.pdf"), replacement = file("Перевыпуск.pdf", "d");
    const oversized = "Слишком большой.pdf";
    await fileAdapter([[], ["Неверный.exe", oversized], [replacement.fileName]], {
      [oversized]: { error: "Тестовый отказ адаптера при превышении 100 МБ" },
      [replacement.fileName]: replacement,
    });
    if (!editor) {
      await openFile(btn(active, "Открыть " + license.fileName), license);
      for (const command of ["Добавить файлы", "Заменить файл", "Убрать из карточки"]) assert.equal(await btn(active, command).count(), 0);
      return;
    }
    const docs = active.locator(".company-documents");
    const addFiles = btn(docs, "Добавить файлы");
    const before = await digest();
    await check(addFiles, "отменить выбор файла в адаптере без изменения карточки", async () => {
      const adapter = await pickedFiles();
      assert.equal(adapter.picks.length, 2);
      assert.deepEqual(adapter.copies, []);
      assert.deepEqual(await digest(), before);
      assert.equal(await docs.locator(".collapsible-editor-block").count(), 1);
    });
    await check(addFiles, "отсеять расширение до копирования и отобразить тестовый отказ по размеру", async () => {
      const error = await docs.getByRole("alert").innerText();
      assert.ok(error.includes("Неподдерживаемый формат") && error.includes("100 МБ"));
      assert.deepEqual((await pickedFiles()).copies, [oversized]);
      assert.equal(await docs.locator(".collapsible-editor-block").count(), 1);
      assert.deepEqual(await digest(), before);
    });
    await expand("Лицензия");
    await openFile(btn(docs, "Открыть " + license.fileName), license);
    await check(btn(docs, "Заменить файл"), "снять подтверждение сверки при замене файла", async () => {
      await btn(docs, "Открыть " + replacement.fileName).waitFor();
      assert.equal(await field(docs, "Владелец и условия сверены с файлом").isChecked(), false);
    });
    await saveCopy("перечитать новую ссылку на документ без устаревшей сверки", 2, c => {
      assert.equal(c.documents.length, 1);
      assert.equal(c.documents[0].relativePath, replacement.relativePath);
      assert.equal(c.documents[0].sha256, replacement.sha256);
      assert.equal(c.documents[0].checkedHash, undefined);
      assert.equal(c.documents[0].ownerId, undefined);
    });
    await openButton(2).click();
    await expand("Перевыпуск");
    const confirm = dialog("Убрать документ из карточки?");
    const remove = btn(docs, "Убрать из карточки");
    const savedReplacement = await digest();
    const requestRemoval = () => check(remove, "запросить подтверждение именно для нового документа до изменения данных", async () => {
      await confirm.waitFor();
      assert.match(await confirm.locator(".dialog-body").innerText(), /«Перевыпуск»/);
      assert.equal(await btn(confirm, "Убрать").isEnabled(), true);
      assert.deepEqual(await digest(), savedReplacement);
    });
    await requestRemoval();
    await check(btn(confirm, "Отмена"), "оставить заменённый документ в форме", async () => {
      await hidden(confirm);
      await btn(docs, "Открыть " + replacement.fileName).waitFor();
    });
    await requestRemoval();
    await check(btn(confirm, "Убрать"), "снять документ с карточки", () => docs.getByText("Документы компании (0)", { exact: true }).waitFor());
    await saveCopy("перечитать пустой список документов", 2, c => assert.deepEqual(c.documents, []));
  }

  async function prepare(stage) {
    const list = structuredClone(companies);
    if (stage === contactsAndLinks && !editor) {
      const c = list[3], person = c.decisionMakers[0];
      Object.assign(person, { fullName: "Тестовый контакт П. П.", position: "Координатор", notes: "Звонок «по заявке» № 7", isPrimary: false });
      c.decisionMakers.push({ ...person, id: "p12", fullName: "Второй контакт", isPrimary: true });
      c.affiliations[0].targetCompanyId = companies[6].id;
    }
    if (stage === licenseDates || stage === documentCommands) {
      const attachment = file("Лицензия.pdf");
      list[2].documents = [{ ...attachment, id: "doc-1", type: "Лицензия", name: "Лицензия", ownerId: list[2].id,
        number: "QA-98", issuedAt: "2028-02-28", expiresAt: "2028-03-01", notes: "",
        licenseScope: "Проект", clauses: ["1", "3"], checkedHash: attachment.sha256 }];
    }
    if (stage === signers) list[7].authorizedSigners[0].document = file("Доверенность.pdf");
    await seed(list, stage === paymentLink);
  }

  try {
    companies = await preview(page, editor);
    const base = [filtersAndSort, inspectCards, selectionAndExport, chatPane, changeCompany];
    if (editor) base.push(archiveAndRestore, createBranch);
    const extra = [emptyAndRetry, pageSizes, columnWidths, scrollAndCopy, historyAfterSort, contactsAndLinks,
      licenseDates, signers, documentCommands, switchRole, globalSearch, paymentLink, excerptToDraft, draftToCompany];
    for (const stage of [...base, ...extra]) {
      const group = extra.includes(stage) ? "extra" : "base";
      if (![group, "all", stage.name].some(s => stagesRequested.has(s))) continue;
      stagesRun.add(stage.name);
      const start = results.length;
      try {
        // Reset session-only filters between independent stages. Stored records survive reloads.
        if (group === "extra") await prepare(stage);
        else {
          if (stage !== base[0]) await page.reload();
          await expectRows(external);
          assert.equal(await page.locator(".workspace-access-chip strong").innerText(), mode);
        }
        const original = await digest();
        await stage();
        if (!editor && stage !== pageSizes) assert.deepEqual(await digest(), original);
        assert.deepEqual(errors, []);
        console.log("Companies stage passed", mode, stage.name, results.length - start);
      } catch (error) {
        results.length = start;
        failures.push(mode + " / " + stage.name);
        console.error(mode, stage.name, String(error.stack || error).slice(0, 1400));
      }
    }
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}

try {
  for (const editor of [false, true]) await run(editor);
  for (const name of stagesRequested) assert.ok(["all", "base", "extra"].includes(name) || stagesRun.has(name), "Неизвестный сценарий " + name);
  assert.ok(stagesRun.size > 0);
  assert.deepEqual(failures, []);
  console.log("Companies UI: verified interactions", results.length);
} finally {
  emitQa("QA_VERIFIED", results);
  await browser.close();
}
