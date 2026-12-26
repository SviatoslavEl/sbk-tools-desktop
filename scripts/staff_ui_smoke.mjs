import { collectInteractions } from "./interaction_probe.mjs";
// Run only against the isolated Vite development server. Synthetic browser storage only.
import { createRequire } from "node:module";
import { strict as assert } from "node:assert";
const { chromium } = createRequire(import.meta.url)("playwright");
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true });
const page = await browser.newPage({ viewport: { width: 1366, height: 768 }, locale: "ru-RU", timezoneId: "Europe/Moscow" });
await collectInteractions(page);
page.setDefaultTimeout(12000);
const errors = [];
page.on("pageerror", e => errors.push(String(e)));
const button = (name, root = page) => root.getByRole("button", { name, exact: true });
try {
  await page.clock.setFixedTime(new Date("2028-02-29T10:00:00Z"));
  await page.goto("http://127.0.0.1:1428");
  await page.locator(".sidebar").waitFor();
  await page.evaluate(async () => {
    const { emptyStaff, emptyStaffDocument, emptyOrganizationalAssignment } = await import("/src/modules/staff/types.ts");
    const rows = ["Александровский Анатолий", "Ярцев Василий"].map((fullName, i) => ({
      id: crypto.randomUUID(), title: fullName, archived: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      payload: {
        ...emptyStaff(), fullName,
        organizationalAssignments: [{
          ...emptyOrganizationalAssignment(), legalEntity: "Тест", department: "Аудит", position: "Эксперт",
          status: "Работает", engagementType: "Штат", startDate: i ? "2023-01-01" : "",
        }],
        documents: [{ ...emptyStaffDocument(), name: i ? "CISA" : "CISSP", issuedDate: "2027-01-01",
          expiresDate: i ? "2028-02-28" : "2028-02-29", seriesNumber: "QA-" + (i + 1) }],
      },
    }));
    localStorage.setItem("sbk-tools:records:staff", JSON.stringify(rows));
    localStorage.setItem("sbk-tools:last-tool", "staff");
  });
  await page.reload();
  const registry = page.locator(".staff-list");
  const rows = registry.locator(".registry-staff-table tbody tr:not(.department-group-row)");
  await rows.nth(1).waitFor();
  assert.equal(await registry.locator('[data-tone="amber"] strong').innerText(), "1");
  await button("Подробно", registry).click();
  await rows.first().getByText(/Не подтверждена дата начала/).waitFor();
  for (const [width, height] of [[1600, 900], [1220, 800], [1024, 650], [780, 560]]) {
    await page.setViewportSize({ width, height });
    const dimensions = await rows.first().evaluate(async row => {
      await document.fonts.ready;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const info = row.querySelector("td:nth-child(7) > small");
      const name = row.querySelector(".sticky-cell strong");
      const range = document.createRange();
      range.selectNodeContents(name);
      return {
        separate: getComputedStyle(info).display === "block",
        lines: range.getClientRects().length,
        overflow: name.scrollWidth - name.clientWidth,
      };
    });
    assert.ok(dimensions.separate, "Статус и причина слились при ширине " + width);
    assert.ok(dimensions.lines <= 2 && dimensions.overflow <= 1, "Перенос ФИО при ширине " + width + " " + JSON.stringify(dimensions));
  }
  await page.setViewportSize({ width: 1366, height: 768 });
  const sort = registry.locator("thead th:nth-child(2) .sortable-header");
  await sort.click();
  assert.match(await rows.first().innerText(), /Александровский/);
  await sort.click();
  assert.match(await rows.first().innerText(), /Ярцев/);
  const search = registry.getByPlaceholder("ФИО, юрлицо, сертификат или номер");
  await search.fill("CISSP");
  await rows.nth(1).waitFor({ state: "hidden" });
  assert.match(await rows.first().innerText(), /Александровский/);
  await search.fill("");
  await button("Сертификаты", registry).click();
  await button("Числится в штате · 2", registry).click();
  await button("Штат подтверждён на дату · 1", registry).click();
  assert.equal(await registry.locator(".staff-certs tbody tr").count(), 1);
  assert.match(await registry.locator(".staff-certs tbody").innerText(), /Ярцев/);
  await button("Действуют · 1", registry).click();
  assert.match(await registry.locator(".staff-certs tbody").innerText(), /Александровский/);
  await button("Люди", registry).click();
  await button("Редактировать сотрудника Ярцев Василий", registry).click();
  const card = page.getByRole("dialog", { name: "Карточка человека" });
  const email = card.getByLabel("Email", { exact: true });
  await email.fill("invalid@@example.test");
  await button("Сохранить карточку", card).click();
  assert.equal(await email.getAttribute("aria-invalid"), "true");
  await email.fill("qa@example.test");
  await button("Сохранить карточку", card).click();
  await card.waitFor({ state: "hidden" });
  await page.reload();
  await button("Редактировать сотрудника Ярцев Василий", registry).click();
  assert.equal(await email.inputValue(), "qa@example.test");
  await button("Закрыть карточку сотрудника", card).click();
  await button("Добавить человека", registry).click();
  await button("Сохранить карточку", card).click();
  await card.getByText("Заполните ФИО.").waitFor();
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("sbk-tools:records:staff")).length), 2);
  assert.deepEqual(errors, []);
  console.log("Staff UI: four widths, status, sorting, search, certificates, validation, save and reload passed");
} finally {
  await browser.close();
}
