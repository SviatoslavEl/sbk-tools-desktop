import { collectInteractions } from "./interaction_probe.mjs";
// Synthetic Vite preview. Never start a native worker, make model requests or use a persistent browser profile.
import { strict as assert } from "node:assert";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
const { chromium } = createRequire(import.meta.url)("playwright");
const origin = "http://127.0.0.1:1428";
const dir = join(process.env.SBK_UI_REPORTS || "test-results", "intelligence");
mkdirSync(dir, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true });
const page = await browser.newPage({ viewport: { width: 1366, height: 768 }, locale: "ru-RU", timezoneId: "Europe/Moscow" });
await collectInteractions(page);
page.setDefaultTimeout(12000);
const errors = [], measurements = [];
page.on("pageerror", e => errors.push(e.message));
await page.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
await page.addInitScript(() => localStorage.setItem("sbk-tools:last-tool", "intelligence"));
const button = (name, root = page) => root.getByRole("button", { name, exact: true });
const chat = page.locator(".iw-chat");
const input = chat.getByLabel("Сообщение для ИИ", { exact: true });
const dialog = page.getByRole("dialog");
const count = name => page.evaluate(name => window.qaCalls.filter(c => c.kind === name).length, name);
const measure = async (screen, sizes = [[780, 560], [1280, 720], [1366, 768], [1536, 864], [1920, 1080], [2560, 1440]]) => {
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    const details = await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const visible = sel => [...document.querySelectorAll(sel)].filter(el => el.clientHeight && el.clientWidth);
      const overflow = visible(".iw-chat, .iw-chat-composer, .iw-chat-main, .iw-chat-composer-actions, .iw-task, .iw-sources, .iw-connection, .dialog-body")
        .filter(el => el.scrollWidth > el.clientWidth + 2).map(el => [el.className, el.scrollWidth - el.clientWidth]);
      return { overflow, buttons: visible(".intelligence-workbench button, .dialog button").length };
    });
    measurements.push({ screen, width, height, ...details });
    if (details.overflow.length) console.log("WARN", screen, width, JSON.stringify(details.overflow));
    if ([780, 1920].includes(width)) await page.screenshot({path:join(dir, screen + "-" + width + ".png")});
  }
  await page.setViewportSize({ width: 1366, height: 768 });
};
try {
  await page.goto(origin);
  await chat.waitFor();
  await input.fill("Тестовый черновик");
  await input.press("Enter");
  await page.locator("#iw-model").waitFor();
  await measure("connection");
  await page.evaluate(async () => {
    const { getWorkspaceInfo } = await import("/src/lib/storage.ts");
    const workspace = await getWorkspaceInfo();
    window.qaCalls = [];
    let token = 0;
    window.__TAURI_INTERNALS__ = {
      transformCallback: () => ++token,
      unregisterCallback: () => {},
      async invoke(cmd, args) {
        if (cmd === "workspace_info") return workspace;
        if (cmd === "plugin:dialog|open") return ["/synthetic/Смета.pdf"];
        if (cmd === "scanner_run") return {
          fileName: "Смета.pdf", extractedText: "Смета QA 900", sha256: "a".repeat(64), fragments: [], warnings: [],
        };
        if (cmd === "test_intelligence_connection") return { models: ["qwen3:4b"], message: "Тест" };
        if (cmd === "run_intelligence_chat") {
          const question = args.turns.at(-1).content;
          const probe = question.startsWith("Проверка связи.");
          window.qaCalls.push({kind: probe ? "probe" : "chat", question});
          return { text: probe ? "ОК" : "Сумма по смете 900 ₽.", truncated: false };
        }
        if (cmd === "run_intelligence_analysis") {
          window.qaCalls.push({kind: "analysis", question: args.prompt});
          const items = [{ destination: "procurement", title: "Тестовая закупка", fields: { name: "Поставка ламп", subject: "Поставка ламп" } }];
          return { text: JSON.stringify({ items }), model: "qwen3:4b" };
        }
        throw new Error("Команда вне тестового сценария: " + cmd);
      },
    };
  });
  await button("Qwen через Ollama").click();
  await page.locator("#iw-api-key").fill("QA-FIXTURE-ONLY");
  await button("Сохранить подключение").click();
  assert.ok(!await page.evaluate(() => localStorage.getItem("sbk-intelligence-connections-v1")?.includes("QA-FIXTURE-ONLY")));
  await button("Проверить подключение").click();
  await button("Перейти в чат").click();
  assert.equal(await input.inputValue(), "Тестовый черновик");
  assert.equal(await count("probe"), 1);
  assert.equal(await count("chat"), 0);
  await button("＋ Новый проект", chat).click();
  await dialog.getByLabel("Название проекта").fill("Поставка света");
  await button("Создать проект", dialog).click();
  await dialog.waitFor({state:"hidden"});
  await button("＋ Файлы", chat).click();
  await button("Источники · 1", chat).click();
  await button("Сверить текст", dialog).click();
  await dialog.getByText("Смета QA 900", {exact:true}).waitFor();
  await measure("sources", [[780,560],[1920,1080]]);
  await page.keyboard.press("Escape");
  await dialog.waitFor({state:"hidden"});
  await input.fill("Найди договор №12345");
  await button("Найти в базе", chat).waitFor();
  await chat.locator(".iw-chat-tools summary").click();
  assert.ok(await button("Подготовить КП", chat).isDisabled());
  assert.ok(await button("Подготовить закупку", chat).isDisabled());
  await page.keyboard.press("Escape");
  await input.fill("Какая сумма по смете?");
  await input.press("Enter");
  await chat.getByText("Сумма по смете 900 ₽.", {exact:true}).waitFor();
  assert.equal(await count("chat"), 1);
  assert.ok(await page.evaluate(() => window.qaCalls.some(c => c.kind === "chat" && c.question.includes("Смета QA 900") && !c.question.includes("/synthetic/"))));
  await measure("chat");
  await button("Действия с открытым чатом", chat).click();
  await dialog.getByLabel("Название чата").fill("Смета на освещение");
  await button("Переименовать", dialog).click();
  await dialog.waitFor({state:"hidden"});
  await button("Действия с открытым чатом", chat).click();
  await button("Архивировать чат", dialog).click();
  await button("Архив чатов", chat).click();
  await button("Вернуть из архива", chat).click();
  await button("Настроить подключение").click();
  await page.getByLabel("Где работает модель", {exact:true}).selectOption("external");
  await page.locator("#iw-endpoint").fill("https://qa.example.test/v1");
  await button("Проверить подключение").click();
  await button("Перейти в чат").click();
  await button("Повторить", chat).click();
  await dialog.waitFor();
  assert.match(await dialog.innerText(), /qa\.example\.test\/v1/);
  assert.equal(await count("chat"), 1);
  await measure("consent", [[780,560],[1920,1080]]);
  await button("Отмена", dialog).click();
  assert.equal(await count("chat"), 1);
  await button("Разбор документов").click();
  await page.locator(".iw-text-entry summary").click();
  await page.locator("#iw-source-name").fill("Извещение");
  await page.locator("#iw-source-text").fill("Поставка ламп");
  await button("Добавить текст").click();
  await button("Добавить результат: Карточка закупки").click();
  await page.getByLabel("Подготовка с ИИ", {exact:true}).check();
  await measure("analysis");
  await page.locator(".iw-task .iw-actions > button.primary").click();
  await dialog.waitFor();
  assert.equal(await count("analysis"), 0);
  await button("Отправить запрос", dialog).click();
  await page.locator('.iw-card[data-destination="procurement"]').first().waitFor();
  assert.equal(await count("analysis"), 1);
  await page.reload();
  await chat.getByText("Смета на освещение", { exact:true }).first().waitFor();
  await button("Чаты", chat).click();
  await page.waitForFunction(() => document.querySelector(".iw-chat-composer textarea")?.value === "Тестовый черновик");
  assert.deepEqual(errors, []);
  console.log("AI UI passed. Synthetic IPC, project, search, archive, remote consent, analysis, persisted draft.");
} catch (error) {
  await page.screenshot({ path:join(dir, "failure.png") }).catch(() => {});
  throw error;
} finally {
  writeFileSync(join(dir, "layout.json"), JSON.stringify({ errors, measurements }, null, 2));
  await browser.close();
}
