// Isolated localhost preview. No desktop profile or shared database is opened.
// XLSX checks cover the exact request sent to the writer, not a file on disk.
import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
import { collectInteractions, emitQa } from "./interaction_probe.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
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
  // Retain the application's own permissions, filtering, fresh read and workbook builder.
  // Intercept only the preview role and the unsupported native write boundary.
  await page.route(/\/src\/lib\/storage\.ts(?:\?.*)?$/, async route => {
    const response = await route.fetch();
    let body = await response.text();
    if (!editor) body = body.replace("editor: true,", "editor: false,");
    const writer = /async function writeXlsx\s*\([^)]*\)\s*\{/;
    assert.ok(writer.test(body), "Не найден адаптер записи XLSX в Vite");
    body = body.replace(writer, header => header +
      '\nif (window.qaCompanySheets) { window.qaCompanySheets.push(structuredClone([arguments[0], arguments[1]])); return; }\n');
    await route.fulfill({ response, body });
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

  try {
    companies = await preview(page, editor);
    const original = await digest();
    const stages = [filtersAndSort, inspectCards, selectionAndExport, chatPane, changeCompany];
    if (editor) stages.push(archiveAndRestore, createBranch);
    for (const stage of stages) {
      try {
        // Reset session-only filters between independent stages. Stored records survive reloads.
        if (stage !== stages[0]) await page.reload();
        await expectRows(external);
        assert.equal(await page.locator(".workspace-access-chip strong").innerText(), mode);
        await stage();
        if (!editor) assert.deepEqual(await digest(), original);
      } catch (error) {
        failures.push(mode + " / " + stage.name);
        console.error(mode, stage.name, String(error).slice(0, 1200));
      }
    }
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}

try {
  for (const editor of [false, true]) await run(editor);
  assert.deepEqual(failures, []);
  console.log("Companies UI: verified interactions", results.length);
} finally {
  emitQa("QA_VERIFIED", results);
  await browser.close();
}
