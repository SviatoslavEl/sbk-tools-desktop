import { collectInteractions, emitQa } from "./interaction_probe.mjs";
// Synthetic contracts only. Exercise a suspended list read without pausing browser input.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const { chromium } = createRequire(import.meta.url)("playwright");
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
const { records: [record], companies } = JSON.parse(readFileSync(process.env.SBK_PAYMENT_FIXTURE, "utf8"));
delete record.payload.payments;
Object.assign(record.payload, { currency: "", number: "№ 0042", amount: 654321.87, paidAmount: 428.16 });
const records = Array.from({ length: 72 }, (_, i) => ({
  ...record, id: "demo-" + i, payload: { ...record.payload, number: "№ " + String(42 + i).padStart(4, "0") },
}));
const key = "sbk-tools:records:contract-experience";
const verified = [];
const btn = (root, name) => root.getByRole("button", { name, exact: true });
const dialog = (page, name) => page.getByRole("dialog", { name, exact: true });
const hidden = locator => locator.waitFor({ state: "hidden" });
const saved = page => page.evaluate(k => JSON.parse(localStorage.getItem(k)), key);

function verifier(page, editor, errors) {
  return async (control, action, post, execute = c => c.click()) => {
    const target = await control.evaluate(e => window.qaTarget(e));
    const { width, height } = page.viewportSize();
    assert.equal(target[1], editor ? "Режим редактора" : "Режим просмотра");
    console.log("Contract", target[1], target[4], action);
    await execute(control);
    await post();
    assert.deepEqual(errors, []);
    verified.push([...target, action, width, height]);
  };
}

async function checkViewerPrice(page, check) {
  const drawer = page.getByRole("dialog", { name: "Просмотр: Договор № 0042", exact: true });
  await drawer.waitFor();
  assert.equal(await page.locator(".workspace-access-chip strong").innerText(), "Режим просмотра");
  assert.equal(await drawer.getByRole("button", { name: "Сохранить договор" }).count(), 0);
  const summary = drawer.locator(".contract-read-summary");
  const payments = summary.getByRole("button", { name: "Этапы и оплаты", exact: true });
  await payments.waitFor();
  for (const width of [1220, 390, 1220]) {
    await page.setViewportSize({ width, height: 760 });
    const metrics = await summary.evaluate(async root => {
      await document.fonts.ready;
      const body = root.closest(".drawer-body");
      const card = root.closest(".registry-read-card").getBoundingClientRect();
      const area = root.getBoundingClientRect();
      if (body.scrollWidth > body.clientWidth + 1 || root.scrollWidth > root.clientWidth + 1 ||
          area.left < card.left || area.right > card.right || card.right > innerWidth + 1 || card.left < -1)
        throw Error("Горизонтальное переполнение карточки договора");
      const boxes = ["button", ".contract-price > span", ".registry-money", ".contract-price-currency", "small"].map(selector => {
        const element = root.querySelector(selector);
        const rect = element.getBoundingClientRect();
        if (!rect.width || !rect.height || rect.left < area.left - 1 || rect.right > area.right + 1 ||
            rect.top < area.top - 1 || rect.bottom > area.bottom + 1 || element.scrollWidth > element.clientWidth + 1)
          throw Error("Текст не помещается в блок цены: " + selector);
        return { rect, text: element.innerText.replace(/\s+/g, " ").trim() };
      });
      let gap = Infinity;
      for (const [i, { rect: a }] of boxes.entries()) {
        for (const { rect: b } of boxes.slice(i + 1)) {
          gap = Math.min(gap, Math.max(a.left - b.right, b.left - a.right, a.top - b.bottom, b.top - a.bottom));
        }
      }
      return { drawerWidth: card.width, gap, labels: boxes.map(b => b.text) };
    });
    assert.deepEqual(metrics.labels, [
      "Этапы и оплаты", "Действующая цена", "654 321,87", "валюта не указана", "Эквивалент не подтверждён",
    ]);
    assert.ok(metrics.gap >= 3, "Касание или наложение в блоке цены при ширине " + width);
    if (width === 1220) assert.ok(Math.abs(metrics.drawerWidth - 600) <= 1);
    console.log({ editor: false, width, drawerWidth: metrics.drawerWidth, priceGap: metrics.gap });
  }
  await check(payments, "вернуться к этапам договора № 0042", async () => {
    await hidden(drawer);
    assert.match(await page.locator(".pc-detail-view h2").innerText(), /^Договор № 0042/);
  });
}

// Separate data for registry assertions. Only one contract has complete, shareable evidence.
// The attachments are synthetic metadata; no document is opened or sent anywhere.
function registryFixture() {
  const directory = structuredClone(companies);
  const parties = directory.companies;
  const performer = parties.find(c => c.scope === "internal");
  const customer = parties.find(c => c.scope === "external");
  const other = { ...performer, name: "Учебный подрядчик", id: "party-extra" };
  parties.push(other);
  const rows = [
    ["00042", "2026-11-20", 400000, "Выполнен", customer.name],
    ["ПР-103", "2025-03-15", 300000, "Приостановлен", "Центр"],
    ["ПР-101", "2023-02-01", 100000, "Заключён", "База"],
    ["ПР-102", "2024-01-31", 200000, "Исполняется", "Маяк"],
  ].map(([number, date, amount, stage, name], i) => {
    const owner = i ? other : performer;
    const client = i ? { ...customer, name, id: "customer-" + i } : customer;
    if (i) parties.push(client);
    const documents = i ? [] : ["Договор", "Акт"].map((type, n) => {
      const hash = (n ? "a" : "b").repeat(64);
      return {
        type, name: type, id: "example-" + n, relativePath: "fixtures/sample-" + n + ".pdf", comment: "",
        sha256: hash, checkedHash: hash, verifiedAt: "2026-12-10", signedBy: "both", signature: "edo",
        customerSignedAt: "2026-12-10", signatureSource: "Учебный пример", coveredAmount: amount, releaseApproved: true,
      };
    });
    const payload = {
      ...record.payload, number, date, amount, stage, documents, currency: "RUB",
      customer: name, customerCompanyId: client.id, performingLegalEntity: owner.name, performingLegalEntityId: owner.id,
      startDate: date, endDate: i ? "2027-01-16" : "2026-12-10", subject: i ? "Полигон" : "Станция",
      industry: i ? "Связь" : "Энергетика", serviceType: i ? "Монтаж" : "Обследование",
      contractRole: i ? "Субподрядчик" : "Генеральный подрядчик", reviewAvailable: !i,
      useInBids: i ? "" : "Учебная заявка", disclosureAllowed: !i, discloseFiles: !i,
      paymentStatus: i ? "Частично оплачено" : "Полностью оплачено", paidAmount: i ? 15000 : amount,
      actsStatus: i ? "Подписаны частично" : "Подписаны полностью", responsible: "Группа " + number,
    };
    if (!i) payload.taxBase = "gross";
    return { ...record, id: "example-" + i, title: number + " · " + name, payload };
  });
  return { rows, directory };
}

async function checkRegistry(page, editor, check) {
  const { rows, directory } = registryFixture();
  const all = rows.map(r => r.payload.number);
  const first = [all[0]];
  await page.setViewportSize({ width: 1536, height: 940 });
  await page.evaluate(({ key, rows, directory }) => {
    localStorage.setItem("sbk-tools:last-tool", "contracts");
    localStorage.setItem(key, JSON.stringify(rows));
    localStorage.setItem("sbk-tools:draft:contract-experience:company-directory-v1",
      JSON.stringify({ value: directory, savedAt: new Date().toISOString() }));
  }, { key, rows, directory });
  await page.reload();
  const module = page.locator(".contracts-list");
  const table = module.locator(".registry-contracts-table");
  const filters = module.locator(".experience-filters");
  const toolbar = module.locator(".registry-toolbar");
  const columns = module.locator(".registry-display-options");
  const numbers = () => table.locator("tbody .sticky-cell button strong").allTextContents();
  async function expectRows(expected) {
    await columns.getByText("Найдено: " + expected.length, { exact: true }).waitFor();
    assert.deepEqual(await numbers(), expected);
  }
  const field = (root, label) => root.getByLabel(label, { exact: true });
  const control = (name, value, expected, root = filters, input = false) => {
    const locator = input ? field(root, name) : root.getByRole("combobox", { name, exact: true });
    return check(locator, "отбор по полю «" + name + "», строк " + expected.length, async () => {
      const raw = await locator.inputValue();
      assert.equal(input ? raw.replace(/\s/g, "") : raw, value);
      await expectRows(expected);
    }, c => input ? c.fill(value) : c.selectOption(value));
  };
  const more = filters.locator(".experience-more");
  const display = columns.locator("details");
  const toggle = (details, open) => check(details.locator("summary"), open ? "раскрыть" : "свернуть", async () => {
    assert.equal(await details.evaluate(e => e.open), open);
  });
  const query = toolbar.getByPlaceholder("Юрлицо, номер, заказчик, предмет");
  const search = (term, expected) => check(query, "поиск, строк " + expected.length, async () => {
    assert.equal(await query.inputValue(), term);
    await expectRows(expected);
  }, c => c.fill(term));
  const reset = (label = "Сбросить все", expected = all) => check(btn(module, label), "очистить поиск и все ограничения", async () => {
    await expectRows(expected);
    assert.equal(await query.inputValue(), "");
    assert.equal(await more.locator("summary").textContent(), "Фильтры (0)");
    assert.equal(await field(filters, "Основание даты").inputValue(), "endDate");
    assert.ok(await module.locator(".registry-toolbar select, .experience-more input, .experience-more select")
      .evaluateAll(fields => fields.every(f => !f.value)));
  });
  await expectRows(all);
  assert.equal(await page.locator(".page-symbol").getAttribute("data-tool"), "contracts");
  assert.deepEqual(await saved(page), rows);
  for (const name of ["Добавить договор", "Сверка с 1С", "Добавить из файла", "Обновить из файла"]) {
    assert.equal(await btn(toolbar, name).count(), Number(editor));
  }
  if (editor) for (const name of ["Добавить из файла", "Обновить из файла"]) {
    const preview = dialog(page, "Проверка импорта договоров");
    await check(btn(toolbar, name), "открыть предварительный просмотр неполного CSV и отменить без записи", async () => {
      await preview.waitFor();
      assert.ok(await btn(preview, "Импортировать (1)").isDisabled());
      if (name === "Обновить из файла") assert.match(await preview.innerText(), /Договор не найден/i);
      await check(btn(preview,"Отмена"), "закрыть предварительный просмотр, сверить исходный реестр", async () => {
        await hidden(preview);
        assert.deepEqual(await saved(page), rows);
      });
    });
  }
  await search("Полигон", all.slice(1));
  await reset();
  for (const [label, value] of [["Юрлицо", rows[0].payload.performingLegalEntity], ["Стадия", "Выполнен"], ["Оплата", "Полностью оплачено"]]) {
    await control(label, value, first, toolbar);
    await reset();
  }
  for (const months of [12, 24, 36]) {
    await check(btn(filters, months + " мес."), "проверить обе границы периода в месяцах", async () => {
      assert.equal(await field(more, "С").inputValue(), (2026 - months / 12) + "-12-25");
      assert.equal(await field(more, "По").inputValue(), "2026-12-25");
      await expectRows(first);
    });
  }
  await control("Основание даты", "date", [all[0], all[1], all[3]]);
  await reset();
  await toggle(more, true);
  await control("С", "2027-01-01", all.slice(1), filters, true);
  await control("По", "2026-12-25", [], filters, true);
  await filters.getByRole("alert").waitFor();
  await reset();
  await hidden(filters.getByRole("alert"));
  await control("По", "2026-12-10", first, filters, true);
  await reset();
  await control("Стоимость от, ₽", "200000", [all[0], all[1], all[3]], filters, true);
  await control("Стоимость до, ₽", "200000", [all[3]], filters, true);
  await reset();
  for (const [label, value] of [
    ["Отрасль", "Энергетика"], ["Услуга", "Обследование"], ["Роль", "Генеральный подрядчик"],
    ["Отзыв", "yes"], ["Использован ранее", "yes"], ["Передача реквизитов", "yes"],
    ["Передача нужных файлов", "yes"], ["Приёмка подтверждена", "yes"], ["Нужен документ", "no"],
    ["Нужна проверка", "no"], ["Готовность", "Готов"],
  ]) {
    await control(label, value, first);
    await reset();
  }
  await control("Отрасль", "Энергетика", first);
  await toggle(more, false);
  await search("Полигон", []);
  await reset("Сбросить фильтры");

  const headers = () => table.locator("thead .sortable-header span:first-child").allTextContents();
  const preset = (name, count) => check(btn(columns, name), "проверить число столбцов и ячеек", async () => {
    assert.equal(await btn(columns, name).getAttribute("aria-pressed"), "true");
    assert.equal((await headers()).length, count);
    assert.ok(await table.locator("tbody tr").evaluateAll((rs, count) => rs.every(r => r.cells.length === count + 2), count));
  });
  await preset("Подробно", 11);
  const detailed = await headers();
  await toggle(display, true);
  const options = display.locator("input");
  assert.equal(await options.count(), 11);
  assert.ok(await options.first().isDisabled() && await options.first().isChecked());
  await check(options.first(), "попытаться снять обязательную колонку и сверить состав таблицы", async () => {
    assert.ok(await options.first().isChecked());
    assert.deepEqual(await headers(), detailed);
  }, async c => {
    await c.scrollIntoViewIfNeeded();
    const box = await c.boundingBox();
    assert.ok(box);
    const x = box.x + box.width/2, y = box.y + box.height/2;
    assert.ok(await c.evaluate((e,[x,y]) => e === document.elementFromPoint(x,y),[x,y]));
    await page.mouse.click(x,y);
  });
  for (let i = 1; i < detailed.length; i++) {
    for (const enabled of [false, true]) {
      await check(options.nth(i), (enabled ? "показать " : "скрыть ") + detailed[i], async () => {
        assert.equal(await options.nth(i).isChecked(), enabled);
        assert.deepEqual(await headers(), detailed.filter((_, n) => enabled || n !== i));
        assert.equal(await table.locator("tbody tr").first().locator("td").count(), enabled ? 13 : 12);
      }, c => c.press("Space"));
    }
  }
  await toggle(display, false);
  await preset("Кратко", 4);
  const sortedBy = async (label, property) => {
    const sort = table.getByRole("button", { name: new RegExp("Сортировать по столбцу «" + label + "»") });
    const ascending = [...rows].sort((a, b) => String(a.payload[property]).localeCompare(String(b.payload[property]), "ru", { numeric: true }));
    for (const direction of ["ascending", "descending"]) {
      await check(sort, "сортировка " + (direction === "ascending" ? "по возрастанию" : "по убыванию"), async () => {
        assert.equal(await sort.evaluate(e => e.closest("th").getAttribute("aria-sort")), direction);
        await expectRows((direction === "ascending" ? ascending : [...ascending].reverse()).map(r => r.payload.number));
      });
    }
  };
  for (const [label, key] of [["Заказчик", "customer"], ["Стадия", "stage"], ["Сумма", "amount"], ["Номер и дата", "number"]])
    await sortedBy(label, key);
  const sorted = ["ПР-103", "ПР-102", "ПР-101", "00042"];
  await expectRows(sorted);
  await checkContractActions({page, editor, check, rows, table, toolbar, search, reset, sorted, expectRows, toggle});
}

async function checkContractActions({page, editor, check, rows, table, toolbar, search, reset, sorted, expectRows, toggle}) {
  const row = number => table.locator("tbody tr").filter({ has: page.getByText(number, { exact: true }) });
  const selected = number => row(number).getByRole("checkbox", { name: "Выбрать договор " + number, exact: true });
  const exportDialog = dialog(page, "Экспорт договоров");
  const close = dlg => check(dlg.locator(".dialog-header .icon-button"), "закрыть окно без записи", () => hidden(dlg));
  const preview = async numbers => {
    await check(btn(toolbar, "Экспорт (" + numbers.length + ")"), "проверить права и состав выгрузки", async () => {
      await exportDialog.waitFor();
      const formats = exportDialog.locator(".button-row button");
      assert.equal(await formats.count(), 3);
      assert.deepEqual(await formats.evaluateAll(items => items.map(e => e.disabled)),
        Array(3).fill(!editor || !numbers.length));
      assert.equal(await exportDialog.locator(".registry-export-contents").count(), Number(!!numbers.length));
      if (!editor) assert.match(await exportDialog.innerText(), /включите режим редактора/);
      if (!numbers.length) assert.match(await exportDialog.innerText(), /Отметьте нужные строки/);
    });
    if (numbers.length) {
      const details = exportDialog.locator(".registry-export-contents");
      await check(details.locator("summary"), "сверить номера и заказчиков в выгрузке", async () => {
        await details.locator("li").first().waitFor();
        const expected = rows.filter(r => numbers.includes(r.payload.number)).map(r => r.title);
        assert.deepEqual(await details.locator("li strong").allTextContents(), expected);
      });
    }
    await close(exportDialog);
  };
  const select = (control, expected) => check(control, "Space, выбрано договоров " + expected.length, async () => {
    const labels = await table.locator("tbody input:checked").evaluateAll(nodes => nodes.map(n => n.getAttribute("aria-label")));
    assert.deepEqual(labels, expected.map(n => "Выбрать договор " + n));
    await btn(toolbar, "Экспорт (" + expected.length + ")").waitFor();
    assert.equal(await page.locator(".detail-drawer").count(), 0);
  }, c => c.press("Space"));
  await preview([]);
  for (const number of [sorted[0], sorted[Math.floor(sorted.length / 2)], sorted.at(-1)]) {
    await check(selected(number), "дважды щёлкнуть по флажку, не открывая карточку", async () => {
      await btn(toolbar, "Экспорт (0)").waitFor();
      assert.equal(await table.locator("tbody input:checked").count(), 0);
      assert.equal(await page.locator(".detail-drawer, [role=dialog]:visible").count(), 0);
      await expectRows(sorted);
    }, c => c.dblclick());
  }
  await select(selected("00042"), ["00042"]);
  await preview(["00042"]);
  await select(selected("00042"), []);
  const subset = sorted.slice(0, 3);
  await search("Полигон", subset);
  const selectAll = table.locator("thead input[type=checkbox]");
  await select(selectAll, subset);
  await preview(subset);
  if (editor) {
    const bulk = dialog(page, "Перенести выбранные договоры в архив?");
    await check(btn(toolbar, "В архив выбранные (3)"), "проверить число строк перед архивированием", async () => {
      await bulk.waitFor();
      assert.match(await bulk.innerText(), /Будет перенесено договоров: 3/);
    });
    await check(btn(bulk, "Отмена"), "оставить выбранные договоры в реестре", async () => {
      await hidden(bulk);
      assert.equal(await table.locator("tbody input:checked").count(), 3);
      assert.deepEqual(await saved(page), rows);
    });
  }
  await select(selectAll, []);
  for (const n of subset) {
    await select(selected(n), [n]);
    await preview([n]);
    await select(selected(n), []);
  }
  await reset("Сбросить все", sorted);
  const historyTitle = "История изменений: " + rows[0].title;
  const history = dialog(page, historyTitle);
  await check(btn(row("00042"), historyTitle), "проверить историю именно 00042", async () => {
    await history.getByText(/Сохранённых изменений пока нет/).waitFor();
    assert.equal(await history.getByRole("alert").count(), 0);
  });
  await close(history);
  await toggle(row("00042").locator(".experience-status"), true);
  await toggle(row("00042").locator(".experience-status"), false);

  const editorCard = dialog(page, "Карточка договора");
  const open = async (n, byNumber) => {
    const card = editor ? editorCard : dialog(page, "Просмотр: Договор " + n);
    const target = byNumber ? row(n).locator(".sticky-cell button").first() : btn(row(n), "Открыть договор " + n);
    await check(target, "открыть " + n + " и сверить режим карточки", async () => {
      await card.waitFor();
      assert.equal(await card.locator("header h2").first().innerText(), editor ? n : "Договор " + n);
      assert.equal(await btn(card, "Сохранить договор").count(), Number(editor));
      if (!editor) assert.equal(await card.locator("input").count(), 0);
    });
    return card;
  };
  for (const byNumber of [true, false]) {
    const card = await open("00042", byNumber);
    const closeLabel = editor ? (byNumber ? "Отмена" : "Закрыть карточку договора") : (byNumber ? "Закрыть" : "Закрыть просмотр");
    await check(btn(card, closeLabel), "закрыть, сохранить порядок реестра", async () => {
      await hidden(card);
      await expectRows(sorted);
      assert.deepEqual(await saved(page), rows);
    });
  }
  const pick = dialog(page, "Подбор договоров под закупку");
  await check(btn(toolbar, "Подбор под закупку"), "проверить доступ к критериям отбора", async () => {
    await pick.locator(".contract-selection-controls").waitFor();
    await pick.getByRole("textbox", { name: "Название закупки", exact: true }).waitFor();
  });
  const criteria = pick.locator(".experience-options");
  const unit = pick.getByRole("combobox", { name: "Счётная единица", exact: true });
  await check(criteria.locator("summary"), "раскрыть условия и сверить исходное значение", async () => {
    await unit.waitFor();
    assert.equal(await unit.inputValue(), "contract");
  });
  for (const value of ["assignment", "project", "milestone", "contract"]) {
    await check(unit, "переключить счётную единицу на " + value, async () => {
      assert.equal(await unit.inputValue(), value);
      assert.deepEqual(await saved(page), rows);
    }, c => c.selectOption(value));
  }
  await check(btn(pick, "Закрыть"), "вернуться к списку без записи", async () => {
    await hidden(pick);
    await expectRows(sorted);
    assert.deepEqual(await saved(page), rows);
  });
  const archive = btn(row("00042"), "Архивировать 00042");
  assert.equal(await archive.count(), Number(editor));
  if (editor) {
    const confirmArchive = dialog(page, "Переместить договор в архив?");
    await check(archive, "сверить номер перед архивированием", async () => {
      await confirmArchive.waitFor();
      assert.match(await confirmArchive.innerText(), /00042 останется в базе/);
    });
    await check(btn(confirmArchive, "Отмена"), "отменить архивирование", async () => {
      await hidden(confirmArchive);
      assert.deepEqual(await saved(page), rows);
    });
    const source = dialog(page, "Сверка с выгрузкой 1С");
    await check(btn(toolbar, "Сверка с 1С"), "открыть форму без подключения к 1С", async () => {
      await btn(source, "Выбрать выгрузку").waitFor();
      assert.match(await source.innerText(), /Прямое подключение отключено/);
    });
    await close(source);
    await check(btn(toolbar, "Добавить договор"), "открыть новую карточку", async () => {
      await editorCard.getByRole("heading", { name: "Новый договор", exact: true }).waitFor();
    });
    await check(btn(editorCard, "Сохранить договор"), "отклонить пустую карточку", async () => {
      await editorCard.getByText(/Заполните юрлицо-исполнителя, номер/).waitFor();
      assert.deepEqual(await saved(page), rows);
    });
    await check(btn(editorCard, "Отмена"), "отменить создание", () => hidden(editorCard));
    await search("Полигон", subset);
    const number = "ПР-102";
    const person = editorCard.getByRole("textbox", { name: "Ответственный", exact: true });
    const discard = dialog(page, "Закрыть без сохранения?");
    const owner = "Группа приёмки";
    const changeOwner = value => check(person, "проверить ввод и признак несохранённых изменений", async () => {
      assert.equal(await person.inputValue(), value);
      assert.match(await editorCard.locator(".registry-save-status").innerText(), /Есть несохранённые изменения/);
    }, c => c.fill(value));
    await select(selected(number), [number]);
    await open(number, true);
    await changeOwner("Временная правка");
    await check(btn(editorCard, "Закрыть карточку договора"), "предупредить о потере правок", () => discard.waitFor());
    await check(btn(discard, "Отмена"), "вернуться к несохранённой правке", async () => {
      await hidden(discard);
      assert.equal(await person.inputValue(), "Временная правка");
    });
    await check(btn(editorCard, "Отмена"), "запросить подтверждение отмены", () => discard.waitFor());
    await check(btn(discard, "Закрыть без сохранения"), "отбросить только черновик", async () => {
      await hidden(editorCard);
      await expectRows(subset);
      assert.ok(await selected(number).isChecked());
      assert.deepEqual(await saved(page), rows);
    });
    await open(number, true);
    assert.equal(await person.inputValue(), "Группа " + number);
    await changeOwner(owner);
    await check(btn(editorCard, "Сохранить договор"), "сохранить только ответственного ПР-102", async () => {
      await hidden(editorCard);
      await expectRows(subset);
      assert.ok(await selected(number).isChecked());
      const current = await saved(page);
      assert.equal(current.length, rows.length);
      for (const before of rows) {
        const after = current.find(r => r.id === before.id);
        if (before.payload.number === number) assert.deepEqual(after.payload, { ...before.payload, responsible: owner });
        else assert.deepEqual(after, before);
      }
    });
    await page.reload();
    await row(number).waitFor();
    await open(number, true);
    assert.equal(await person.inputValue(), owner);
    await check(btn(editorCard, "Отмена"), "вернуться после проверки сохранённой записи", () => hidden(editorCard));
  }
  const chat = page.locator(".topbar .workspace-chat-button");
  for (const expanded of [true, false]) {
    await check(chat, expanded ? "показать чат рядом с реестром" : "вернуть место реестру", async () => {
      assert.equal(await chat.getAttribute("aria-expanded"), String(expanded));
      assert.equal(await page.locator(".workspace-chat-pane").isVisible(), expanded);
      await row("00042").waitFor();
    });
  }
  await check(btn(row("00042"), "Этапы и оплаты по договору 00042"), "перейти к оплатам именно договора 00042", async () => {
    assert.match(await page.locator(".pc-detail-view h2").innerText(), /^Договор № 00042/);
    assert.equal(await page.locator(".page-symbol").getAttribute("data-tool"), "payments");
    if (!editor) assert.deepEqual(await saved(page), rows);
  });
}

async function checkClosedSchedule(page, editor, check) {
  const { rows: [record] } = registryFixture();
  await page.setViewportSize({ width: 1440, height: 930 });
  await page.evaluate(async ({ key, record }) => {
    const { defaultPlan, reconcilePlan } = await import("/src/modules/payments/terms.ts");
    Object.assign(record.payload, { stage:"Приостановлен", paymentPlannedDate:"2026-12-15", paymentActualDate:"2026-12-10" });
    const plan = defaultPlan(record), terms = plan.versions[0];
    terms.approved = true;
    plan.legacy.allocations = [{ stageId:terms.stages[0].id, lineId:terms.lines[0].id, amount:terms.amount }];
    record.payload.payments = reconcilePlan(plan, "2026-12-25", true, "2026-12-25");
    localStorage.setItem("sbk-tools:last-tool", "contracts");
    localStorage.setItem(key, JSON.stringify([record]));
    localStorage.removeItem("sbk-registry-widths-contracts-v1");
  }, {key, record});
  await page.reload();
  const table = page.locator(".registry-contracts-table");
  await check(btn(page.locator(".registry-display-options"), "Подробно"), "проверить погашенный график и строки оплаты", async () => {
    const dates = table.locator(".registry-payment-dates");
    await dates.scrollIntoViewIfNeeded();
    assert.deepEqual((await dates.innerText()).split("\n").map(line => line.replace(/\s/g,"")),
      ["Чистыепоступления", "400000,00₽", "Последнее·10.12.2026"]);
    const stage = table.getByText("Приостановлен", {exact:true});
    assert.ok(await stage.evaluate(el => el.clientHeight < 2 * parseFloat(getComputedStyle(el).lineHeight)));
  });
  if (editor) {
    await check(btn(table, "Открыть договор 00042"), "на погашенном графике открытого срока нет", async () => {
      const card = dialog(page, "Карточка договора");
      assert.equal(await card.getByText("Ближайший открытый срок", {exact:true}).locator("..").locator("strong").innerText(), "—");
      const standards = card.getByLabel("Стандарты, через запятую", {exact:true});
      await standards.fill("");
      await standards.pressSequentially("ISO 9001, ISO 27001");
      assert.equal(await standards.inputValue(), "ISO 9001, ISO 27001");
    });
  }
}

async function checkImportSafety(page, check) {
  const { rows, directory } = registryFixture();
  const first = directory.companies.find(c => c.id === "customer-2");
  const owner = directory.companies.find(c => c.id === "party-extra");
  Object.assign(first, { inn:"7721632827", kpp:"772501002" });
  const branch = { ...first, id:"party-branch", legalType:"branch", kpp:"772501003" };
  directory.companies.push(branch);
  const registryKey = "sbk-tools:draft:contract-experience:company-directory-v1";
  await page.setViewportSize({ width: 1050, height: 610 });
  await page.evaluate(({ key, registryKey, rows, directory }) => {
    localStorage.setItem("sbk-tools:last-tool", "contracts");
    localStorage.setItem(key, JSON.stringify(rows));
    localStorage.setItem(registryKey, JSON.stringify({ value: directory, savedAt: new Date().toISOString() }));
  }, {key, registryKey, rows, directory});
  await page.reload();
  const toolbar = page.locator(".contracts-list .registry-toolbar");
  await toolbar.waitFor();
  const preview = dialog(page, "Проверка импорта договоров");
  const open = async (label, csv) => {
    await page.evaluate(text => { window.qaCsv=text; }, csv);
    await check(btn(toolbar, label), "открыть проверку данных договора перед записью", async () => {
      await preview.waitFor();
      await preview.locator(".import-summary").waitFor();
    });
  };
  const submit = n=>btn(preview,"Импортировать (" + n + ")");
  const reject = async (csv, issue, label="Обновить из файла") => {
    const before = await saved(page);
    await open(label,csv);
    assert.ok(await submit(1).isDisabled(), await preview.innerText());
    assert.match(await preview.innerText(), issue);
    await check(btn(preview, "Отмена"), "закрыть ошибочную строку без изменений в базе", async () => {
      await hidden(preview);
      assert.deepEqual(await saved(page), before);
    });
  };
  await reject("Номер;Сумма\nПР-102;абв",/сумм/i);
  await reject("Номер;Дата\nПР-102;31.02.2025",/дат/i);
  await open("Обновить из файла", "Номер;Заказчик;Ответственный\nПР-103;Центр;Группа A\nПР-102;;Группа Б");
  assert.ok(await submit(2).isEnabled(),await preview.innerText());
  await check(submit(2), "изменить два договора, оставив исходного заказчика при пустой ячейке", async () => {
    await hidden(preview);
    await page.getByText("Обновлено договоров: 2", {exact:true}).waitFor();
    const after = await saved(page);
    for(const original of rows){
      const updated = after.find(r=>r.id===original.id);
      const group = { "ПР-103":"Группа A", "ПР-102":"Группа Б" }[original.payload.number];
      if (!group) assert.deepEqual(updated,original);
      else assert.deepEqual(updated.payload, {...original.payload,responsible:group});
    }
  });
  const csv = "Номер;Юрлицо;Заказчик;Предмет;Дата;Сумма;Валюта\nПР-990;" + owner.name + ";" + first.name + ";Ремонт;29.02.2024;250000,50;RUB";
  await open("Добавить из файла", csv);
  const choice = preview.locator(".document-card").getByRole("combobox",{name:/^Заказчик.*выбор из справочника/});
  await choice.waitFor();
  assert.ok(await submit(1).isDisabled());
  for (const c of [first,branch]) {
    const text=await choice.locator('option[value="'+c.id+'"]').innerText();
    assert.ok(text.includes("КПП "+c.kpp),text);
  }
  await check(choice, "различить филиалы по КПП при совпадении ИНН и названий", async () => {
    assert.equal(await choice.inputValue(), branch.id);
    assert.ok(await submit(1).isEnabled(),await preview.innerText());
  },c=>c.selectOption(branch.id));
  await check(submit(1), "добавить договор один раз и повторно прочитать сумму и филиал", async () => {
    await hidden(preview);
    await page.getByText(/Добавлено договоров: 1/).waitFor();
    await page.reload();
    await toolbar.waitFor();
    const added=(await saved(page)).filter(r=>r.payload.number==="ПР-990");
    assert.equal(added.length,1);
    assert.equal(added[0].payload.amount,250000.50);
    assert.equal(added[0].payload.customerCompanyId,branch.id);
    assert.equal(added[0].payload.date,"2024-02-29");
  });
  await reject(csv.replace("ПР-990","пр-990"),/уже есть/,"Добавить из файла");
}

try {
  for (const editor of [false, true]) {
    const page = await browser.newPage({ viewport: { width: 1220, height: 760 }, timezoneId: "Europe/Moscow" });
    await collectInteractions(page);
    page.setDefaultTimeout(11000);
    const errors = [];
    const check = verifier(page, editor, errors);
    page.on("pageerror", e => errors.push(String(e)));
    await page.clock.setFixedTime(new Date("2026-12-25T10:00:00Z"));
    await page.addInitScript(({ key, records }) => {
      if (localStorage.getItem(key)) return;
      localStorage.setItem("sbk-tools:last-tool", "payments");
      localStorage.setItem(key, JSON.stringify(records));
    }, { key, records });
    if (!editor) {
      // Only the local web preview's editor flag is changed. Desktop access is never emulated by a password.
      await page.route(/\/src\/lib\/storage\.ts(?:\?.*)?$/, async route => {
        const response = await route.fetch();
        const body = (await response.text()).replace("editor: true,", "editor: false,");
        await route.fulfill({ response, body });
      });
    }
    if (editor) await page.route(/\/src\/lib\/(files|storage)\.ts(?:\?.*)?$/, async route => {
      const response = await route.fetch();
      const picker = new URL(route.request().url()).pathname.endsWith("/files.ts");
      const match = picker ? /async function chooseOpenPath\([^)]*\)\s*\{/ : /async function readTextFile\([^)]*\)\s*\{/;
      const source = await response.text();
      assert.match(source, match);
      const body = source.replace(match, header => header + (picker
        ? 'if (arguments[0] === "Импорт договоров") return "test-contract.csv";'
        : 'if (arguments[0] === "test-contract.csv") return window.qaCsv ?? "Номер;Заказчик\\nqa-import;Учебный заказчик";'));
      await route.fulfill({ response, body });
    });
    const button = name => page.getByRole("button", { name, exact: true });
    await page.goto("http://127.0.0.1:1428");
    await page.locator(".pay-review").waitFor();
    assert.equal(await page.locator(".workspace-access-chip strong").innerText(), editor ? "Режим редактора" : "Режим просмотра");
    assert.equal(await page.locator(".pay-review tbody tr").count(), 20);
    await check(button("Показать ещё"), "увеличить число строк с 20 до 40", async () => {
      assert.equal(await page.locator(".pay-review tbody tr").count(), 40);
    });
    const register = page.locator(".pay-contract-register");
    await check(button("Договоры и этапы"), "открыть список договоров", () => register.waitFor());
    const card = page.locator(".pc-detail-view");
    const openIssue = () => check(button("Уточнить валюту договора").first(), "открыть № 0042 и сверить права", async () => {
      await card.waitFor();
      assert.match(await card.locator("h2").innerText(), /^Договор № 0042/);
      assert.equal(await button("Указать валюту").count(), Number(editor));
    });
    await openIssue();
    if (editor) {
      const dlg = page.getByRole("dialog");
      await check(button("Указать валюту"), "открыть пустое поле валюты", async () => {
        await dlg.waitFor();
        assert.equal(await dlg.getByPlaceholder("RUB").inputValue(), "");
      });
      await page.keyboard.press("Escape");
      await dlg.waitFor({ state: "hidden" });
    }
    const history = button("Условия и история");
    for (const width of [1220, 960, 780]) {
      await page.setViewportSize({ width, height: 760 });
      await check(button("Этапы"), "выбрать вкладку этапов", async () => {
        assert.equal(await button("Этапы").getAttribute("aria-pressed"), "true");
        assert.equal(await history.getAttribute("aria-pressed"), "false");
      });
      await history.scrollIntoViewIfNeeded();
      await card.locator("h2").evaluate(e => window.getSelection().selectAllChildren(e));
      const top = () => history.evaluate(b => b.getBoundingClientRect().top - b.closest(".pc-detail-view").getBoundingClientRect().top);
      const y = await top();
      await page.evaluate(async () => {
        const cache = await import("/src/lib/uiListCache.ts");
        const module = "contract-experience";
        const data = cache.getUiListSnapshot(module).data;
        if (!data) throw Error("Contract fixture unavailable");
        void cache.ensureUiListSnapshot(module, () => new Promise(resolve => {
          window.finishRead = () => resolve(structuredClone(data));
        }), true);
      });
      await page.locator(".pay-detail-title").getByText("Обновление…").waitFor();
      assert.ok(Math.abs((await top()) - y) < 1, "Tabs moved while reading contracts");
      if (editor) assert.ok(await button("Указать валюту").isDisabled());
      await check(history, "во время обновления сменить вкладку и перевести фокус Tab", async () => {
        assert.equal(await history.getAttribute("aria-pressed"), "true");
        await page.keyboard.press("Tab");
        assert.ok(await button("Расчёт").evaluate(e => e === document.activeElement));
        await page.evaluate(() => window.finishRead());
        await hidden(page.locator(".pay-detail-title").getByText("Обновление…"));
        assert.equal(await history.getAttribute("aria-pressed"), "true");
        if (editor) assert.ok(await button("Указать валюту").isEnabled());
      });
      console.log({ editor, width, duringRefresh: "tabs active, focus moved, write locked" });
    }
    await check(button("← К списку"), "вернуться из карточки к реестру оплат", () => register.waitFor());
    if (!editor) {
      await openIssue();
      await check(button("Карточка договора"), "открыть для просмотра № 0042", () =>
        dialog(page, "Просмотр: Договор № 0042").waitFor());
      await checkViewerPrice(page, check);
    }
    await check(btn(page.locator(".sidebar"), "Главная"), "вернуться без изменения договоров", async () => {
      await page.locator(".dashboard-module").waitFor();
      assert.deepEqual(await saved(page), records);
    });
    await checkRegistry(page, editor, check);
    if(editor) await checkImportSafety(page, check);
    await checkClosedSchedule(page, editor, check);
    assert.deepEqual(errors, []);
    await page.close();
  }
} finally {
  emitQa("QA_VERIFIED", verified);
  await browser.close();
}
