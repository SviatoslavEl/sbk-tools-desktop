import { collectInteractions } from "./interaction_probe.mjs";
// Run against an isolated localhost Vite preview. Never uses the installed app's profile.
import { createRequire } from "node:module";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { strict as assert } from "node:assert";
const { chromium } = createRequire(import.meta.url)("playwright");
const dir = process.env.SBK_PAYMENT_REPORTS;
const seed = JSON.parse(readFileSync(process.env.SBK_PAYMENT_FIXTURE, "utf8"));
mkdirSync(dir, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true });
const page = await browser.newPage({
  viewport: { width: 1366, height: 768 },
  locale: "ru-RU",
  timezoneId: "Europe/Moscow",
});
await collectInteractions(page);
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (e) => {
  if (e.type() === "error") errors.push(e.text());
});
await page.clock.setFixedTime(new Date("2026-12-25T10:00:00Z"));
page.setDefaultTimeout(5500);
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
const btn = (name) => page.getByRole("button", { name, exact: true });
const shot = async (name) => {
  await page.mouse.move(1, 1);
  await page.waitForTimeout(200);
  const dims = await page
    .locator(".pay-root")
    .evaluate((e) => [
      e.clientWidth,
      e.scrollWidth,
      e.getBoundingClientRect().bottom,
      e.closest(".tool-content")?.scrollWidth,
      e.closest(".tool-content")?.clientWidth,
    ]);
  console.log(name, dims);
  await page.screenshot({ path: join(dir, name + ".png") });
  assert.ok(dims[0] + 1 >= dims[1] && (dims[3] == null || dims[3] <= dims[4] + 1), "Горизонтальный выход " + name);
};
const fields = () => page.locator(".pay-filters input");
const digest = () =>
  page.evaluate(() =>
    ["sbk-tools:records:contract-experience", "sbk-tools:draft:contract-experience:payments-ledger-v1"].map((k) =>
      localStorage.getItem(k),
    ),
  );
try {
  await page.goto("http://127.0.0.1:1428");
  await page.locator(".pay-top").waitFor();
  const before = await digest();
  await shot("01-summary");
  assert.match((await page.locator(".pay-metrics").innerText()).replace(/\s/g, ""), /220000,00/);
  const flow = page.locator(".pay-flow .payviz-plot-hit");
  await btn("Год").click();
  assert.equal(await flow.count(), 12);
  await btn("Квартал").click();
  await btn("Месяц").click();
  assert.equal(await flow.count(), 5);
  assert.match(await flow.last().getAttribute("aria-label"), /Будущий период/);
  await btn("План-факт").click();
  const panel = page.locator(".pay-plan-table");
  assert.equal(await panel.locator("tbody tr").count(), 5);
  assert.equal(await panel.locator("tbody tr").last().locator("td").nth(2).innerText(), "—");
  const accumulated = page.getByLabel("Накопительно");
  await accumulated.check();
  assert.match(await flow.nth(1).getAttribute("aria-label"), /01.12.2026 — 13.12.2026/);
  assert.equal(await panel.getByRole("button").nth(1).innerText(), "13.12");
  assert.ok((await page.locator(".pay-flow svg text").allTextContents()).includes("13.12"));
  await panel.getByRole("button").nth(1).click();
  assert.match(await page.getByRole("dialog").innerText(), /01.12.2026 — 13.12.2026/);
  await page.keyboard.press("Escape");
  await accumulated.uncheck();
  await btn("К просрочке").click();
  await page.locator(".pay-ages .pay-bands button").nth(1).click();
  const d = page.getByRole("dialog");
  await d.waitFor();
  assert.match(await d.innerText(), /10 дн/);
  await d.locator("td button").first().click();
  await page.locator(".pc-detail-view").waitFor();
  await shot("02-contract");
  await btn("← К списку").click();
  await btn("Показать руководителю").click();
  await shot("03-meeting");
  await page.getByText("Скрыть конфиденциальные данные", { exact: true }).click();
  await shot("04-hidden");
  assert.doesNotMatch(await page.locator(".pay-root").innerText(), /Пример|Смирнова|Демонстрация|00042/);
  await btn("Выйти из показа").click();
  await page.getByRole("button", { name: /^Период и фильтры/ }).click();
  await fields().first().fill("2026-12-15");
  await page.waitForTimeout(150);
  assert.match(await page.locator(".metric.overdue strong").innerText(), /^0,00/);
  await btn("На сегодня").click();
  await btn("Графики").click();
  const choose = page.getByLabel("Данные графика");
  const category = page.getByLabel("Группировка графика");
  const points = page.locator(".payviz-plot-hit");
  await choose.waitFor();
  await shot("13-columns");
  assert.equal(await points.count(), 5);
  await points.nth(1).focus();
  assert.match((await page.locator(".payviz-plot-hint").innerText()).replace(/\s/g, ""), /100000,00/);
  await page.keyboard.press("Enter");
  await d.waitFor();
  assert.match((await d.innerText()).replace(/\s/g, ""), /100000,00/);
  await page.keyboard.press("Escape");
  await btn("Линии").click();
  await btn("Прогноз").click();
  assert.equal(await page.locator(".payviz-plot .payviz-line").count(), 2);
  await shot("14-lines");
  await btn("Области").click();
  assert.equal(await page.locator(".payviz-plot .payviz-line").count(), 2);
  await shot("14b-area");
  await page.getByLabel("Интервал графика").selectOption("months");
  assert.equal(await points.count(), 1);
  await page.getByLabel("Интервал графика").selectOption("weeks");
  await btn("Кольцо").click();
  await btn("Факт").click();
  assert.match((await page.locator(".payviz-ring").innerText()).replace(/\s/g, ""), /100000,00/);
  await choose.selectOption("aging");
  await btn("Число платежей").click();
  assert.match(await points.nth(1).getAttribute("aria-label"), /1 шт/);
  await page.setViewportSize({ width: 1024, height: 650 });
  await shot("15-aging");
  await points.nth(1).click();
  await d.waitFor();
  assert.match(await d.innerText(), /10 дн/);
  await page.keyboard.press("Escape");
  await choose.selectOption("rates");
  await btn("Таблица").click();
  assert.match((await page.locator(".payviz tbody").innerText()).replace(/\s/g, ""), /70%40%30%/);
  assert.ok(await btn("Кольцо").isDisabled());
  await choose.selectOption("money");
  await btn("Полосы").click();
  await shot("16-money");
  await category.selectOption("manager");
  assert.match(await points.first().getAttribute("aria-label"), /Ирина/);
  await btn("Показать руководителю").click();
  await page.getByText("Скрыть конфиденциальные данные", { exact: true }).click();
  assert.doesNotMatch(await page.locator(".pay-root").innerHTML(), /Пример|Смирнова|Демонстрация|00042/);
  await shot("17-private");
  await btn("Выйти из показа").click();
  await category.selectOption("contract");
  await points.first().click();
  await page.locator(".pc-detail-view").waitFor();
  await btn("← К списку").click();
  assert.equal(await category.inputValue(), "contract");
  await page.getByRole("button", { name: /^Период и фильтры/ }).click();
  await fields().first().fill("2026-12-15");
  await page.waitForTimeout(100);
  assert.match((await points.first().getAttribute("aria-label")).replace(/\s/g, ""), /Просрочено0,00/);
  await btn("На сегодня").click();
  await btn("Сводка").click();
  assert.deepEqual(await digest(), before, "Графики изменили исходные данные");
  await page.setViewportSize({ width: 1366, height: 768 });
  console.log("OK — графики, суммы, типы, переходы, срез, режим показа и конфиденциальность");
  await btn("Просрочено").click();
  await btn("Договоры и этапы").click();
  await page.getByRole("checkbox", { name: "Отметить 00042" }).check();
  await page.getByLabel("Форма Excel").selectOption("selected");
  await shot("05-register");
  assert.equal(await btn("В Excel").isEnabled(), true);
  await btn("Календарь").click();
  await shot("06-calendar");
  await btn("Договорные сроки ⇄").click();
  await btn("90 дней").click();
  await btn("Неделя").click();
  await btn("Платежи").click();
  await shot("07-journal");
  await btn("Проверка переноса").click();
  await page.getByRole("dialog").waitFor();
  await page.getByRole("dialog").getByRole("button", { name: "Закрыть", exact: true }).click();
  await btn("Импорт XLSX / CSV").click();
  await page.getByRole("dialog").waitFor();
  await shot("08-import");
  await page.keyboard.press("Escape");
  await btn("Сводка").click();
  assert.equal(await btn("Просрочено").getAttribute("aria-pressed"), "true");
  await page.setViewportSize({ width: 1024, height: 720 });
  await shot("09-small");
  await btn("Сбросить").click();
  assert.equal(await btn("В Excel").isEnabled(), false);
  assert.deepEqual(await digest(), before, "просмотр изменил исходные данные");
  await page.setViewportSize({ width: 1366, height: 768 });
  await btn("Платежи").click();
  async function upload() {
    await btn("Импорт XLSX / CSV").click();
    const csv =
      "Дата;Сумма;ID договора;Внешний ID;№ документа;Назначение платежа\r\n25.12.2026;15 000,55;" +
      seed.records[0].id +
      ";bank-qa;00045;Тестовая оплата\r\n";
    await page
      .locator(".pay-import input[type=file]")
      .setInputFiles({ name: "Выписка.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
    await page.locator(".pay-import-result").waitFor();
  }
  await upload();
  await shot("10-statement");
  await btn("Записать операции (1)").click();
  await btn("Записать").click();
  await d.waitFor({ state: "detached" });
  let [records, ledger] = await digest();
  assert.equal(JSON.parse(records)[0].payload.paidAmount, 315000.55);
  assert.equal(JSON.parse(ledger).value.operations.length, 3);
  await upload();
  await page.getByText("Возможный дубль", { exact: true }).waitFor();
  assert.equal(await btn("Записать операции (0)").isEnabled(), false);
  await shot("11-duplicate");
  await page.getByText(/История и отмена загрузки/).click();
  await d.locator("details[open] .pay-import-tools select").selectOption({ index: 1 });
  await d.getByLabel("Причина отмены").fill("Тест отмены");
  await btn("Отменить пакет").click();
  await btn("Отменить пакет").last().click();
  await d.waitFor({ state: "detached" });
  [records, ledger] = await digest();
  assert.equal(JSON.parse(records)[0].payload.paidAmount, 300000);
  assert.equal(JSON.parse(ledger).value.operations[2].cancelled, true);
  console.log("OK — CSV preview, commit, duplicate detected, undo imported batch.");
  await page.evaluate(({ records }) => {
    delete records[0].payload.payments;
    localStorage.setItem("sbk-tools:records:contract-experience", JSON.stringify(records));
    localStorage.removeItem("sbk-tools:draft:contract-experience:payments-ledger-v1");
  }, seed);
  await page.reload();
  await btn("Платежи").click();
  await btn("Проверка переноса").click();
  await page.getByLabel(/Все неперенесённые/).check();
  await shot("12-migration");
  await btn("Перенести отмеченные · 1").click();
  await page.getByText(/Перенесено карточек/).waitFor();
  await d.getByRole("button", { name: "Закрыть", exact: true }).click();
  await btn("Проверка переноса").click();
  assert.equal(await page.getByLabel(/Все неперенесённые/).count(), 0);
  [records, ledger] = await digest();
  assert.equal(JSON.parse(records)[0].payload.payments.legacy.paidAmount, 30000000);
  assert.equal(JSON.parse(ledger).value.operations.length, 0);
  console.log("OK — перенос исходной суммы без повторного поступления.");
  assert.deepEqual(errors, []);
  console.log("OK — фильтр, просмотр, договор, срез, режим показа, журнал, выбор, календарь и импорт");
} catch (e) {
  console.error(errors, e);
  console.error((await page.locator("body").innerText()).slice(-1350));
  await page.screenshot({ path: join(dir, "error.png") });
  process.exitCode = 1;
} finally {
  writeFileSync(join(dir, "errors.json"), JSON.stringify(errors));
  await browser.close();
}
