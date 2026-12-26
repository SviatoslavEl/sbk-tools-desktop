import { collectInteractions } from "./interaction_probe.mjs";
// Synthetic contracts only. Exercise a suspended list read without pausing browser input.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const { chromium } = createRequire(import.meta.url)("playwright");
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
const { records: [record] } = JSON.parse(readFileSync(process.env.SBK_PAYMENT_FIXTURE, "utf8"));
delete record.payload.payments;
Object.assign(record.payload, { currency: "", number: "№ 0042", amount: 654321.87, paidAmount: 428.16 });
const records = Array.from({ length: 72 }, (_, i) => ({
  ...record, id: "demo-" + i, payload: { ...record.payload, number: "№ " + String(42 + i).padStart(4, "0") },
}));
const key = "sbk-tools:records:contract-experience";

async function checkViewerPrice(page) {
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
  await payments.click();
  assert.match(await page.locator(".pc-detail-view h2").innerText(), /^Договор № 0042/);
}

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
    if (!editor) {
      await button("Уточнить валюту договора").first().click();
      await button("Карточка договора").click();
      await checkViewerPrice(page);
    }
    await page.locator(".sidebar").getByRole("button", { name: "Главная", exact: true }).click();
    await page.locator(".dashboard-module").waitFor();
    assert.deepEqual(await page.evaluate(k => JSON.parse(localStorage.getItem(k)), key), records);
    assert.deepEqual(errors, []);
    await page.close();
  }
} finally {
  await browser.close();
}
