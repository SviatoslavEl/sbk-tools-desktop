import { collectInteractions } from "./interaction_probe.mjs";
/** Independent browser acceptance. Only synthetic records in fresh, temporary browser contexts. */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";

const { chromium } = createRequire(import.meta.url)("playwright");
const origin = "http://127.0.0.1:1428";
const output = process.env.SBK_ACCEPTANCE_OUTPUT || "tmp/check/acceptance-ui";
const recordsKey = "sbk-tools:records:contract-experience";
const directoryKey = "sbk-tools:draft:contract-experience:company-directory-v1";
const target = "ПР-102";
const newOwner = "Отдел «Сметы и контроль» № 2";
const searchTerm = "Полигон";
const stage = "Исполняется";
const payment = "Частично оплачено";

function sampleData() {
  const savedAt = "2024-01-31T12:00:00.000Z";
  const companies = ["Учебный исполнитель", "Учебный заказчик"].map((name, i) => ({
    id: `party-${i}`, name, scope: i ? "external" : "internal", source: "manual",
    shortName: "", inn: "", kpp: "", ogrn: "", address: "", contact: "", notes: "",
    affiliations: [], decisionMakers: [], authorizedSigners: [], archived: false,
    createdAt: savedAt, updatedAt: savedAt,
  }));
  // A similar number, a different stage, a different payment status and unrelated subjects.
  const rows = [103, 105, 101, 104, 102, ...Array.from({ length: 15 }, (_, i) => 106 + i)].map(n => {
    const number = `ПР-${n}`;
    const payload = {
      number, date: "2024-01-31", performingLegalEntity: companies[0].name, performingLegalEntityId: companies[0].id,
      customer: companies[1].name, customerCompanyId: companies[1].id,
      subject: `${n <= 105 ? "Полигон" : "Склад"} № ${n}`, industry: n <= 105 ? "Энергетика" : "Связь",
      serviceType: "Обследование", standards: [], workScope: "", contractRole: "Генеральный подрядчик",
      amount: 100000, ourShareAmount: 100000, currency: "RUB", startDate: "2024-02-01", endDate: "2027-01-31",
      stage: n === 104 ? "Приостановлен" : stage, paymentStatus: n === 105 ? "Ожидается" : payment,
      actsStatus: "Подписаны частично", paidAmount: n === 105 ? 0 : 15000, paymentPlannedDate: "",
      paymentActualDate: n === 105 ? "" : "2024-02-29", nextImportantDate: "", responsible: `Группа ${n}`,
      contact: "", contactName: "", contactPosition: "", contactPhone: "", contactEmail: "",
      reviewAvailable: false, disclosureAllowed: false, discloseCustomer: false, discloseNumber: false,
      discloseSubject: false, discloseAmount: false, documents: [], notes: "",
    };
    return { id: `fixture-${n}`, title: number, payload, archived: false, createdAt: savedAt, updatedAt: savedAt };
  });
  return [
    { name: recordsKey, value: JSON.stringify(rows) },
    { name: directoryKey, value: JSON.stringify({ savedAt, value: { schemaVersion: 3, companies } }) },
  ];
}

const button = (parent, name) => parent.getByRole("button", { name, exact: true });
const role = (parent, type, name) => parent.getByRole(type, { name, exact: true });
const now = () => performance.now();
async function exercise(browser, viewport) {
  const context = await browser.newContext({
    viewport, locale: "ru-RU", deviceScaleFactor: 1, serviceWorkers: "block",
    storageState: { cookies: [], origins: [{ origin, localStorage: sampleData() }] },
  });
  await context.route("**/*", route => new URL(route.request().url()).origin === origin
    ? route.continue() : route.abort());
  const page = await context.newPage();
  await collectInteractions(page);
  page.setDefaultTimeout(10000);
  const report = { viewport, browser: browser.version(), revision: process.env.GITHUB_SHA, steps: [], errors: [] };
  page.on("pageerror", error => report.errors.push(error.message));
  const shot = name => page.screenshot({ path: join(output, `${viewport.width}-${name}.png`), animations: "disabled" });
  async function step(name, work) {
    const start = now();
    const entry = { name, passed: false };
    report.steps.push(entry);
    await work();
    entry.passed = true;
    entry.elapsedMs = Math.round(now() - start);
    console.log(`[${viewport.width}] ${name} ✓`);
  }

  const registry = role(page, "region", "Список договоров");
  const row = registry.getByRole("row").filter({ has: page.getByText(target, { exact: true }) });
  const selected = role(row, "checkbox", `Выбрать договор ${target}`);
  const query = page.getByPlaceholder("Юрлицо, номер, заказчик, предмет");
  const stageFilter = role(page, "combobox", "Стадия");
  const paymentFilter = role(page, "combobox", "Оплата");
  const sortByNumber = registry.getByRole("button", { name: /Сортировать по столбцу «Номер и дата»/ });
  const card = role(page, "dialog", "Карточка договора");
  const owner = role(card, "textbox", "Ответственный");
  const confirm = role(page, "dialog", "Закрыть без сохранения?");
  const saved = () => page.evaluate(key => JSON.parse(localStorage.getItem(key)), recordsKey);
  const found = count => page.getByText(`Найдено: ${count}`, { exact: true }).waitFor();
  const openRegistry = async () => {
    await button(page.getByRole("navigation", { name: "Рабочие инструменты" }), "Реестр договоров").click();
    await row.waitFor();
  };
  const checkSelection = async () => {
    await found(3);
    assert.equal(await query.inputValue(), searchTerm);
    assert.equal(await stageFilter.inputValue(), stage);
    assert.equal(await paymentFilter.inputValue(), payment);
    assert.equal(await sortByNumber.getAttribute("aria-pressed"), "true");
    assert.deepEqual(await registry.getByText(/^ПР-\d+$/).allTextContents(), ["ПР-101", "ПР-102", "ПР-103"]);
    assert.equal(await selected.isChecked(), true);
  };
  const openTarget = async () => {
    await row.getByText(target, { exact: true }).click();
    await role(card, "heading", target).waitFor();
    assert.equal(await role(card, "combobox", "Стадия").inputValue(), stage);
  };
  try {
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    await step("Открыть реестр с 20 договорами", async () => {
      await openRegistry();
      await found(20);
    });
    const initial = await saved();
    await step("Найти ПР-102, прочитать стадию и оплату, проверить три строки по порядку", async () => {
      await query.fill(searchTerm);
      await found(5);
      await stageFilter.selectOption({ label: stage });
      await found(4);
      await paymentFilter.selectOption({ label: payment });
      await found(3);
      await sortByNumber.click();
      await selected.check();
      await checkSelection();
      await row.getByText(stage, { exact: true }).waitFor();
      await button(page, "Подробно").click();
      await row.getByText(payment, { exact: true }).waitFor();
      await button(page, "Кратко").click();
      await shot("registry");
    });
    await step("Изменить ответственного и сохранить, сохранив фильтры, порядок и выбор", async () => {
      await openTarget();
      assert.equal(await owner.inputValue(), "Группа 102");
      await owner.fill(newOwner);
      await shot("editor");
      await button(card, "Сохранить договор").click();
      await card.waitFor({ state: "hidden" });
      await checkSelection();
      const after = await saved();
      assert.equal(after.length, initial.length);
      for (const before of initial) {
        const updated = after.find(r => r.id === before.id);
        if (before.payload.number === target) {
          assert.deepEqual(updated.payload, { ...before.payload, responsible: newOwner });
          assert.equal(updated.archived, false);
          assert.equal(updated.createdAt, before.createdAt);
        } else assert.deepEqual(updated, before);
      }
    });
    await step("Отменить правку через Esc и подтверждение, сверить сохранённую версию", async () => {
      const before = await saved();
      await openTarget();
      assert.equal(await owner.inputValue(), newOwner);
      await owner.fill("Временная правка");
      await page.keyboard.press("Escape");
      await confirm.waitFor();
      await shot("confirm");
      await button(confirm, "Отмена").click();
      assert.equal(await owner.inputValue(), "Временная правка");
      await button(card, "Закрыть карточку договора").click();
      await button(confirm, "Закрыть без сохранения").click();
      await card.waitFor({ state: "hidden" });
      await checkSelection();
      assert.deepEqual(await saved(), before);
    });
    await step("Перезагрузить страницу и заново открыть ПР-102", async () => {
      await page.reload({ waitUntil: "domcontentloaded" });
      await openRegistry();
      await openTarget();
      assert.equal(await owner.inputValue(), newOwner);
      await button(card, "Отмена").click();
      await card.waitFor({ state: "hidden" });
    });
    await step("Смоделировать новую версию записи и сохранить оба значения при конфликте", async () => {
      await openTarget();
      await owner.fill("Черновик редактора");
      // Simulated external write to the preview store, not a second Windows/SMB client.
      const concurrent = await page.evaluate(({ key, number }) => {
        const rows = JSON.parse(localStorage.getItem(key));
        const other = rows.find(row => row.payload.number === number);
        other.updatedAt = new Date(Date.parse(other.updatedAt) + 1000).toISOString();
        other.payload.responsible = "Другой редактор";
        localStorage.setItem(key, JSON.stringify(rows));
        return rows;
      }, { key: recordsKey, number: target });
      await button(card, "Сохранить договор").click();
      await card.getByRole("alert").filter({ hasText: /Карточка изменилась/ }).waitFor();
      assert.equal(await owner.inputValue(), "Черновик редактора");
      assert.deepEqual(await saved(), concurrent);
      await button(card, "Отмена").click();
      await button(confirm, "Закрыть без сохранения").click();
      await card.waitFor({ state: "hidden" });
    });
    await step("Сбросить основные и дополнительные фильтры из пустой выдачи", async () => {
      await button(page, "Сбросить все").click();
      await found(20);
      await query.fill(searchTerm);
      await found(5);
      const filters = page.getByText(/^Фильтры \(\d+\)$/);
      await filters.click();
      await role(page, "combobox", "Отрасль").selectOption({ label: "Связь" });
      await filters.click();
      await role(page, "heading", "Ничего не найдено").waitFor();
      await button(page, "Сбросить фильтры").click();
      assert.equal(await query.inputValue(), "");
      assert.equal(await filters.innerText(), "Фильтры (0)");
      await found(20);
    });
    assert.deepEqual(report.errors, []);
  } catch (error) {
    report.failure = error.message;
    await shot("failed").catch(() => {});
    throw error;
  } finally {
    await writeFile(join(output, `${viewport.width}-result.json`), JSON.stringify(report, null, 2));
    await context.close();
  }
}

await mkdir(output, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true });
try {
  for (const viewport of [{ width: 1280, height: 720 }, { width: 1920, height: 1080 }]) {
    try { await exercise(browser, viewport); }
    catch (error) { console.error(viewport, error); process.exitCode = 1; }
  }
} finally {
  await browser.close();
}
