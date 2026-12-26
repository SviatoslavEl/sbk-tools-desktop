import { collectInteractions } from "./interaction_probe.mjs";
// Synthetic contracts only. Exercise a suspended list read without pausing browser input.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const { chromium } = createRequire(import.meta.url)("playwright");
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
const { records: [record] } = JSON.parse(readFileSync(process.env.SBK_PAYMENT_FIXTURE, "utf8"));
delete record.payload.payments;
Object.assign(record.payload, { currency: "", number: "№ 0042", paidAmount: 428.16 });
const records = Array.from({ length: 72 }, (_, i) => ({
  ...record, id: "demo-" + i, payload: { ...record.payload, number: "№ " + String(42 + i).padStart(4, "0") },
}));
const key = "sbk-tools:records:contract-experience";
try {
  for (const editor of [false, true]) {
    const page = await browser.newPage({ viewport: { width: 1220, height: 760 }, timezoneId: "Europe/Moscow" });
await collectInteractions(page);
    page.setDefaultTimeout(11000);
    const errors = [];
    page.on("pageerror", e => errors.push(String(e)));
    await page.clock.setFixedTime(new Date("2026-12-25T10:00:00Z"));
    await page.addInitScript(({ key, records }) => {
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
    const button = name => page.getByRole("button", { name, exact: true });
    await page.goto("http://127.0.0.1:1428");
    await page.locator(".pay-review").waitFor();
    assert.equal(await page.locator(".workspace-access-chip strong").innerText(), editor ? "Режим редактора" : "Режим просмотра");
    assert.equal(await page.locator(".pay-review tbody tr").count(), 20);
    await button("Показать ещё").click();
    assert.equal(await page.locator(".pay-review tbody tr").count(), 40);
    await button("Договоры и этапы").click();
    await button("Уточнить валюту договора").first().click();
    const card = page.locator(".pc-detail-view");
    await card.waitFor();
    assert.match(await card.locator("h2").innerText(), /^Договор № 0042/);
    assert.equal(await button("Указать валюту").count(), Number(editor));
    if (editor) {
      await button("Указать валюту").click();
      const dlg = page.getByRole("dialog");
      await dlg.waitFor();
      assert.equal(await dlg.getByPlaceholder("RUB").inputValue(), "");
      await page.keyboard.press("Escape");
      await dlg.waitFor({ state: "hidden" });
    }
    const history = button("Условия и история");
    for (const width of [1220, 960, 780]) {
      await page.setViewportSize({ width, height: 760 });
      await button("Этапы").click();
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
      await history.click();
      assert.equal(await history.getAttribute("aria-pressed"), "true");
      await page.keyboard.press("Tab");
      assert.ok(await button("Расчёт").evaluate(e => e === document.activeElement));
      await page.evaluate(() => window.finishRead());
      await page.locator(".pay-detail-title").getByText("Обновление…").waitFor({ state: "hidden" });
      assert.equal(await history.getAttribute("aria-pressed"), "true");
      if (editor) assert.ok(await button("Указать валюту").isEnabled());
      console.log({ editor, width, duringRefresh: "tabs active, focus moved, write locked" });
    }
    await button("← К списку").click();
    await page.locator(".pay-contract-register").waitFor();
    await page.locator(".sidebar").getByRole("button", { name: "Главная", exact: true }).click();
    await page.locator(".dashboard-module").waitFor();
    assert.deepEqual(await page.evaluate(k => JSON.parse(localStorage.getItem(k)), key), records);
    assert.deepEqual(errors, []);
    await page.close();
  }
} finally {
  await browser.close();
}
