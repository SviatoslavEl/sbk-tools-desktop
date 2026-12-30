// Run on a local Vite server with the synthetic fixture from scripts/payment_demo.ts.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const { chromium } = createRequire(import.meta.url)("playwright");
const seed = JSON.parse(readFileSync(process.env.SBK_PAYMENT_FIXTURE, "utf8"));
const port = Number(process.env.SBK_PAYMENT_PORT || 1428);
const cutoff = "2026-11-30";
const today = "2026-12-28";
const [record] = seed.records;
assert.equal(record.id, "11111111-1111-4111-8111-111111111111", "Use scripts/payment_demo.ts");
assert.equal(record.payload.number, "00042");
Object.assign(record.payload, {
  date: "2026-10-01", amount: 100000, currency: "", paymentActualDate: "2026-10-12", paymentPlannedDate: "",
  paidAmount: 50000, paymentStatus: "Частично оплачено",
});
delete record.payload.payments;
seed.records = [record];
seed.ledger = { operations: [], revision: 0, audit: [] };
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true });

async function exercise(editor, data) {
  const paid = data.records[0].payload.paidAmount;
  const openingAmount = paid + ",00₽";
  const page = await browser.newPage({
    viewport: { width: 1366, height: 768 }, locale: "ru-RU", timezoneId: "Europe/Moscow",
  });
  const errors = [];
  page.on("pageerror", e => errors.push(String(e)));
  page.setDefaultTimeout(5000);
  await page.clock.setFixedTime(new Date(today + "T10:00:00Z"));
  if (!editor) await page.route(/\/src\/lib\/storage\.ts(?:\?.*)?$/, async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace("editor: true,", "editor: false,");
    await route.fulfill({ response, body });
  });
  await page.addInitScript(({ records, ledger, companies }) => {
    if (localStorage.getItem("sbk-tools:last-tool")) return;
    localStorage.setItem("sbk-tools:last-tool", "payments");
    localStorage.setItem("sbk-tools:records:contract-experience", JSON.stringify(records));
    for (const [key, value] of [["payments-ledger-v1", ledger], ["company-directory-v1", companies]]) {
      localStorage.setItem("sbk-tools:draft:contract-experience:" + key, JSON.stringify({ value, savedAt: new Date().toISOString() }));
    }
  }, data);
  const state = () => page.evaluate(() => ({
    records: JSON.parse(localStorage.getItem("sbk-tools:records:contract-experience")),
    ledger: JSON.parse(localStorage.getItem("sbk-tools:draft:contract-experience:payments-ledger-v1")).value,
  }));
  const button = (name, root = page) => root.getByRole("button", { name, exact: true });
  const dialog = page.getByRole("dialog");
  const card = page.locator(".pc-detail-view");
  const overview = card.locator(".pc-overview");
  const content = async target => (await target.innerText()).replace(/\s/g, "");
  const save = async name => {
    await button(name, dialog).click();
    await dialog.waitFor({ state: "hidden" });
  };
  const open = async () => {
    await button("Платежи").click();
    await button("Проверка переноса").click();
    await dialog.getByRole("button", { name: /00042/ }).click();
    await overview.waitFor();
  };
  const register = async () => {
    await button("← К списку", card).click();
    await button("Договоры и этапы").click();
    await page.locator(".pay-contract-register").waitFor();
  };
  const openRegisterCard = async () => {
    await page.locator(".pay-contract-register").getByRole("button", { name: /00042/ }).click();
    await overview.waitFor();
  };
  const checkDraftFilters = async checked => {
    const before = await state();
    const remarks = button("Есть замечания");
    const unchecked = button("Без сверки поступлений");
    const rows = page.locator(".pay-contract-register tbody tr");
    const verify = async (withRemarks, withoutCheck) => {
      assert.equal(await remarks.getAttribute("aria-pressed"), String(withRemarks));
      assert.equal(await unchecked.getAttribute("aria-pressed"), String(withoutCheck));
      if (checked && withoutCheck) {
        assert.equal(await rows.count(), 0);
        await page.getByText(/^Нет договоров\. Измените отбор/).waitFor();
      } else {
        assert.equal(await rows.count(), 1);
        const row = await content(rows);
        assert.match(row, /00042/);
        assert.match(row, /Графиквчерновике/);
        assert.match(row, checked ? /Поступлениясвереныпо30\.11\.2026/ : /Непроверенос01\.12\.2026по28\.12\.2026/);
      }
    };
    await verify(false, false);
    await remarks.click();
    await verify(true, false);
    await unchecked.click();
    await verify(true, true);
    await remarks.click();
    await verify(false, true);
    await unchecked.click();
    await verify(false, false);
    assert.deepEqual(await state(), before);
    console.log("OK — фильтры замечаний и сверки на черновике", editor ? "редактор" : "просмотр", checked ? cutoff : today);
  };
  const checkCutoff = async ({ draft = false } = {}) => {
    await register();
    const dates = page.locator(".pay-filters input");
    await dates.first().fill(cutoff);
    await dates.nth(1).fill("2026-11-01");
    await dates.nth(2).fill(cutoff);
    await button("На сегодня").waitFor();
    if (draft) await checkDraftFilters(true);
    await button("Сводка").click();
    const summary = await content(page.locator(".pay-root"));
    assert.match(summary, /Сверено1из1/);
    assert.ok(summary.includes(openingAmount));
    assert.match(summary, /Поступилозапериод0,00/);
    await button("Платежи").click();
    await button("Проверка переноса").click();
    assert.match(await content(dialog), /Поступлениясвереныпо30\.11\.2026/);
    assert.doesNotMatch(await content(dialog), /Поступлениянесверены/);
    await button("Закрыть", dialog).click();
    await button("Договоры и этапы").click();
    await openRegisterCard();
    assert.ok((await content(overview)).split("Оплачено").pop().includes(openingAmount));
    assert.match(await content(overview), /свереныпо30\.11\.2026/);
    assert.doesNotMatch(await content(overview), /Непроверено|60000,00/);
    await button("Поступления", card).click();
    assert.match(await content(card), /Пожурналузапериод0,00₽/);
    await register();
    await button("На сегодня").click();
    await dates.nth(2).fill(today);
    await dates.nth(1).fill("2026-12-01");
    if (draft) await checkDraftFilters(false);
    await openRegisterCard();
  };
  try {
    await page.goto("http://127.0.0.1:" + port);
    if (data.records.length === 2) {
      const before = await state();
      await open();
      await button("Поступления", card).click();
      const receipt = card.locator("details.pc-detail").filter({ hasText: "05.12.2026" });
      await receipt.locator("summary").click();
      await button("Распределить", receipt).click();
      const consent = dialog.getByLabel(/Подтверждаю изменение долей/);
      assert.equal(await consent.count(), 0);
      await dialog.getByLabel("Дата изменения").fill("2026-12-15");
      await dialog.getByLabel("Причина изменения").fill("Уточнение распределения");
      await button("Убрать часть 1", dialog).click();
      await dialog.getByLabel("Сумма части").fill("20000");
      assert.ok(!await consent.isChecked());
      assert.match(await content(dialog), /всоставесальдо10000,00₽→0,00₽/);
      await button("Сохранить распределение", dialog).click();
      await dialog.getByText("Сверьте операцию со входящим сальдо.").waitFor();
      assert.deepEqual(await state(), before);
      await consent.check();
      await dialog.getByLabel("Сумма части").fill("19000");
      assert.ok(!await consent.isChecked());
      await dialog.getByLabel("Сумма части").fill("20000");
      await consent.check();
      await save("Сохранить распределение");
      await page.reload();
      const saved = await state();
      assert.equal(saved.ledger.operations.length, 1);
      const [moved] = saved.ledger.operations;
      assert.deepEqual(moved.history[0].allocations, before.ledger.operations[0].allocations);
      assert.equal(moved.allocations[0].amount, 2000000);
      assert.equal(moved.allocations[0].contractId, data.records[1].id);
      assert.deepEqual(errors, []);
      console.log("OK — смена долей общего платежа только после сверки, исходное распределение в истории");
      return;
    }
    if (!editor) {
      const before = await state();
      await open();
      assert.match(await content(overview), /Оплачено50000,00₽/);
      assert.match(await content(card), /Повторновноситьоплатуненужно/);
      for (const name of ["Открыть условия", "Сверить поступления", "Внести оплату", "Распределить входящее сальдо"]) {
        assert.equal(await button(name, card).count(), 0);
      }
      await checkCutoff({ draft: true });
      assert.deepEqual(await state(), before);
      assert.deepEqual(errors, []);
      console.log("OK — режим просмотра, даты и суммы, отсутствие изменений");
      return;
    }
    await button("Платежи").click();
    await button("Проверка переноса").click();
    await dialog.getByLabel(/Все неперенесённые/).check();
    await button("Перенести отмеченные · 1", dialog).click();
    await dialog.getByText(/Перенесено карточек/).waitFor();
    await dialog.getByRole("button", { name: /00042/ }).click();
    await button("Указать валюту", card).click();
    await dialog.getByPlaceholder("RUB").fill("RUB");
    assert.equal(await dialog.getByLabel("Действует с").inputValue(), "2026-10-01");
    await save("Сохранить черновик");
    assert.ok((await content(overview)).includes("Покарточке" + openingAmount));
    await button("Сверить поступления", card).click();
    assert.equal(await dialog.getByLabel("Дата сверки").inputValue(), "");
    await dialog.getByLabel("Сумма оплачена на дату").fill(cutoff);
    await dialog.getByLabel(/Проверил все поступления/).check();
    await button("Сохранить", dialog).click();
    assert.ok(await dialog.getByLabel("Дата сверки").evaluate(input => input.validity.valueMissing));
    assert.equal((await state()).records[0].payload.payments.reconciled, false);
    await dialog.getByLabel("Дата сверки").fill(cutoff);
    await save("Сохранить");
    await page.reload();
    await open();
    await button("Сверить поступления", card).click();
    assert.equal(await dialog.getByLabel("Сумма оплачена на дату").inputValue(), cutoff);
    assert.equal(await dialog.getByLabel("Дата сверки").inputValue(), cutoff);
    assert.ok(await dialog.getByLabel(/Проверил все поступления/).isChecked());
    await save("Сохранить");
    assert.ok((await content(overview)).includes("Оплачено" + openingAmount));
    assert.match(await content(overview), /Непроверенос01\.12\.2026по28\.12\.2026/);
    assert.match(await content(overview), /Графиквчерновике/);
    await button("Условия и история", card).click();
    assert.match(await content(card), /Входящеесальдона30\.11\.2026/);
    await button("Расчёт", card).click();
    assert.ok((await content(card.locator(".pc-calc"))).includes("Оплаченосначаладоговора" + openingAmount));
    await checkCutoff({ draft: true });
    const draft = { ...seed, ...await state() };
    assert.equal(draft.ledger.operations.length, 0);
    console.log("OK — перенос, валюта, черновик, сверка, повторный вход и срез на 30.11");
    await button("Открыть условия", card).click();
    assert.match(await dialog.innerText(), /График поступлений/);
    await save("Утвердить");
    await button("Распределить входящее сальдо", card).click();
    await dialog.getByLabel(/Весь договор/).fill(String(paid));
    await save("Сохранить распределение");
    const allocated = await state();
    assert.equal(allocated.ledger.operations.length, 0);
    assert.equal(allocated.records[0].payload.payments.legacy.allocations[0].amount, paid * 100);
    await button("Поступления", card).click();
    await button("Изменить распределение сальдо", card).click();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert.deepEqual(await state(), allocated);
    console.log("OK — из условий в распределение без записи платежа, отмена правки");
    if (paid === 100000) {
      await checkCutoff();
      await button("Сверить поступления", card).click();
      await dialog.getByLabel("Дата сверки").fill(today);
      await save("Сохранить");
      assert.match(await content(overview), /Оплачено100%/);
      assert.match(await content(overview), /Осталосьпоцене0,00₽/);
      assert.equal((await state()).ledger.operations.length, 0);
      assert.deepEqual(errors, []);
      console.log("OK — полная оплата через сальдо, 100% и остаток 0 без создания операций");
      return;
    }
    await button("Внести оплату", card.locator(".pc-commands")).click();
    await dialog.getByLabel("Дата поступления").fill("2026-12-05");
    await dialog.getByLabel("Сумма, RUB").fill("10000");
    await dialog.getByLabel("Основание подтверждения").fill("Учебный пример");
    await save("Записать платёж");
    assert.match(await content(overview), /Оплачено60000,00₽/);
    await button("Поступления", card).click();
    assert.match(await content(card), /Пожурналузапериод10000,00₽/);
    await checkCutoff();
    assert.equal((await state()).ledger.operations.length, 1);
    console.log("OK — с начала договора 60 000, оборот декабря 10 000, в ноябре 50 000 и 0");
    await register();
    await page.locator(".pay-filters input").first().fill("2026-12-05");
    await openRegisterCard();
    assert.match(await content(overview), /Оплачено60000,00₽/);
    assert.match(await content(overview), /Непроверенос01\.12\.2026по05\.12\.2026/);
    await register();
    await button("На сегодня").click();
    await openRegisterCard();
    await button("Сверить поступления", card).click();
    await dialog.getByLabel("Дата сверки").fill("2026-12-25");
    await save("Сохранить");
    await button("Сверить поступления", card).click();
    await dialog.getByLabel("Дата сверки").fill(today);
    await save("Сохранить");
    await page.reload();
    await open();
    assert.match(await content(overview), /Оплачено60%/);
    assert.match(await content(overview), /Поступлениясвереныпо28\.12\.2026/);
    await checkCutoff();
    console.log("OK — проверка на 05.12 и новая сверка на 28.12 с сохранением ноябрьского среза");
    await button("Поступления", card).click();
    await button("Изменить распределение сальдо", card).click();
    await dialog.getByLabel(/Весь договор/).fill("40000");
    await save("Сохранить распределение");
    await button("Внести оплату", card.locator(".pc-commands")).click();
    await dialog.getByLabel("Дата поступления").fill("2026-10-12");
    await dialog.getByLabel("Сумма, RUB").fill("9000");
    await dialog.getByLabel("Основание подтверждения").fill("Восстановление по учебной выписке");
    await button("Записать платёж", dialog).click();
    await dialog.getByText("Сверьте операцию со входящим сальдо.").waitFor();
    assert.equal((await state()).ledger.operations.length, 1);
    const confirmation = dialog.getByLabel(/Платёж уже входил/);
    await confirmation.check();
    await dialog.getByLabel("Сумма, RUB").fill("10000");
    assert.ok(!await confirmation.isChecked());
    await confirmation.check();
    await save("Записать платёж");
    await button("Поступления", card).click();
    assert.match(await content(card), /Сначаладоговора60000,00₽/);
    const receipt = card.locator("details.pc-detail").filter({ hasText: "12.10.2026" });
    await receipt.locator("summary").click();
    await button("Оформить возврат", receipt).click();
    await dialog.getByLabel("Дата изменения").fill("2026-10-20");
    await dialog.getByLabel("Сумма, RUB").fill("2000");
    await dialog.getByLabel("Основание подтверждения").fill("Учебный возврат");
    await dialog.getByLabel("Причина изменения").fill("Уточнение суммы из выписки");
    await dialog.getByLabel(/Возврат уже учтён/).check();
    await save("Записать возврат");
    await page.reload();
    await open();
    await button("Поступления", card).click();
    assert.match(await content(card), /Сначаладоговора60000,00₽/);
    assert.match(await content(card), /Пожурналузапериод10000,00₽/);
    assert.match(await content(card), /Бездетализации42000,00₽/);
    await checkCutoff();
    assert.equal((await state()).ledger.operations.length, 3);
    assert.deepEqual(errors, []);
    console.log("OK — заполнение по выписке и возврат за октябрь без двойного учёта");

    await register();
    await button("Платежи").click();
    await button("Импорт XLSX / CSV").click();
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), button("Выбрать файл", dialog).click()]);
    await chooser.setFiles({
      name: "recheck.csv",
      mimeType: "text/csv",
      buffer: Buffer.from([
        "Дата;Сумма;ID договора;№ документа",
        "20.12.2026;13000;" + record.id + ";123",
        "26.12.2026;5000;" + record.id + ";124",
      ].join("\r\n")),
    });
    await button("Записать операции (2)", dialog).click();
    await button("Записать", dialog).click();
    await dialog.waitFor({ state: "hidden" });
    await page.reload();
    await button("Договоры и этапы").click();
    await openRegisterCard();
    assert.match(await content(overview), /Нужнаповторнаясверка/);
    await button("Сверить поступления", card).click();
    assert.equal(await dialog.getByLabel("Дата сверки").inputValue(), today);
    assert.match(await content(dialog), /оплачено78000,00₽/);
    const consent = dialog.getByLabel(/Проверил все поступления/);
    assert.equal(await consent.isChecked(), false);
    await consent.check();
    await save("Сохранить");
    await page.reload();
    await button("Договоры и этапы").click();
    await openRegisterCard();
    assert.match(await content(overview), /Поступлениясвереныпо28\.12\.2026/);
    await button("Сверить поступления", card).click();
    await dialog.getByLabel("Ждут повторной сверки").selectOption("2026-12-25");
    assert.equal(await dialog.getByLabel("Дата сверки").inputValue(), "2026-12-25");
    assert.equal(await consent.isChecked(), false);
    assert.match(await content(dialog), /оплачено73000,00₽/);
    await consent.check();
    await save("Сохранить");
    await page.reload();
    await button("Договоры и этапы").click();
    await openRegisterCard();
    assert.match(await content(overview), /Поступлениясвереныпо28\.12\.2026/);
    await register();
    await page.locator(".pay-filters input").first().fill("2026-12-25");
    await openRegisterCard();
    assert.match(await content(overview), /Поступлениясвереныпо25\.12\.2026/);
    await checkCutoff();
    assert.deepEqual(errors, []);
    console.log("OK — поздний импорт, независимые суммы на две даты, повторные сверки и сохранение ноябрьского среза");
    return draft;
  } catch (error) {
    console.error(errors, await (await dialog.isVisible() ? dialog : page.locator("body")).innerText());
    throw error;
  } finally {
    await page.close();
  }
}

try {
  const draft = await exercise(true, seed);
  await exercise(false, draft);
  const shared = structuredClone(draft);
  const [a] = shared.records;
  const b = structuredClone(a);
  b.id = "22222222-2222-4222-8222-222222222222";
  b.payload.number = "00043";
  a.payload.payments.legacy.asOf = "2026-12-10";
  a.payload.payments.reconciledAt = today;
  shared.records.push(b);
  shared.ledger.operations.push({
    id: "shared", date: "2026-12-05", currency: "RUB", amount: 2000000,
    payer: a.payload.customer, recipient: a.payload.performingLegalEntity,
    confirmation: "Учебная выписка", replacesOpening: true,
    allocations: shared.records.map((r, i) => ({ id: "part-" + i, contractId: r.id, amount: 1000000 })),
  });
  await exercise(true, shared);
  const full = structuredClone(seed);
  Object.assign(full.records[0].payload, { paidAmount: 100000, paymentStatus: "Полностью оплачено" });
  await exercise(true, full);
} finally {
  await browser.close();
}
