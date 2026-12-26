import { collectInteractions, emitQa } from "./interaction_probe.mjs";
// Synthetic Vite preview. Never start a native worker, make model requests or use a persistent browser profile.
import { strict as assert } from "node:assert";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
const { chromium } = createRequire(import.meta.url)("playwright");
const origin = "http://127.0.0.1:1428";
const dir = join(process.env.SBK_UI_REPORTS || "test-results", "intelligence");
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true });
const viewport = { width: 1366, height: 768 };
const results = [], failures = [];
const hidden = control => control.waitFor({ state: "hidden" });
const press = key => control => control.press(key);
const fill = value => control => control.fill(value);
const local = "http://127.0.0.1:11434";
const remote = "https://qa.example.test/v1";
const question = "Какая сумма по смете?";
const answer = "Сумма по смете 900 ₽.";
const draft = "Тестовый черновик";
const project = "Поставка света";
const title = "Смета на освещение";

async function run(editor) {
  const mode = editor ? "Режим редактора" : "Режим просмотра";
  const report = editor ? dir : join(dir, "viewer");
  mkdirSync(report, { recursive: true });
  const page = await browser.newPage({ viewport, locale: "ru-RU", timezoneId: "Europe/Moscow" });
  await collectInteractions(page);
  page.setDefaultTimeout(12000);
  const errors = [], measurements = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  if (!editor) await page.route(/^http:\/\/127\.0\.0\.1:1428\/src\/lib\/storage\.ts(?:\?.*)?$/, async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace("editor: true,", "editor: false,");
    await route.fulfill({ response, body });
  });
  await page.addInitScript(() => localStorage.setItem("sbk-tools:last-tool", "intelligence"));
  const button = (name, root = page) => root.getByRole("button", { name, exact: true });
  const chat = page.locator(".iw-chat");
  const history = chat.locator(".iw-chat-history");
  const rows = history.locator("li.iw-chat-history-row");
  const search = history.getByLabel("Найти чат в открытой папке", { exact: true });
  const input = chat.getByLabel("Сообщение для ИИ", { exact: true });
  const dialog = page.getByRole("dialog");
  const settings = page.locator(".iw-connection-editor");
  const model = page.locator("#iw-model");
  const apiKey = page.locator("#iw-api-key");
  const endpoint = page.locator("#iw-endpoint");
  const count = name => page.evaluate(name => window.qaCalls.filter(c => c.kind === name).length, name);
  const heading = async expected => {
    await chat.locator(".iw-chat-title").filter({hasText: expected}).waitFor();
    assert.equal((await chat.locator(".iw-chat-title").innerText()).trim(), expected);
  };
  const expectedMode = async () => {
    assert.equal(await page.locator(".workspace-access-chip strong").innerText(), mode);
    assert.equal(await page.locator(".page-symbol").getAttribute("data-tool"), "intelligence");
  };
  // Capture before the event (a menu or dialog may disappear). Only a verified
  // postcondition can earn credit, independently in each fresh browser context.
  async function check(control, action, post, execute = c => c.click()) {
    await control.waitFor();
    const target = await control.evaluate(e => window.qaTarget(e));
    assert.deepEqual(target.slice(0, 2), ["intelligence", mode]);
    const { width, height } = page.viewportSize();
    console.log("AI", mode, target[4].slice(0, 58), action);
    await execute(control);
    await post();
    assert.deepEqual(errors, []);
    results.push([...target, action, width, height]);
  }
  async function connect(endpointValue, probes) {
    await check(button("Проверить подключение"), "проверить модель отдельным запросом без документов", async () => {
      await page.locator(".iw-model-connected").waitFor();
      assert.equal(await count("probe"), probes);
      const probe = await page.evaluate(() => window.qaCalls.filter(c => c.kind === "probe").at(-1));
      assert.equal(probe.question, "Проверка связи. Ответь только словом ОК.");
      assert.equal(probe.endpoint, endpointValue);
      assert.equal(probe.hasKey, endpointValue === local);
    });
    await check(button("Перейти в чат"), "вернуться к прежнему сообщению после проверки", async () => {
      await hidden(settings);
      await chat.waitFor();
      assert.equal(await input.inputValue(), probes === 1 ? draft : "");
      if (probes === 2) await heading(title);
      assert.equal(await count("chat"), probes - 1);
    });
  }
  const openActions = async expected => {
    await check(button("Действия с открытым чатом", chat), "открыть действия именно выбранного чата", async () => {
      await dialog.getByLabel("Название чата").waitFor();
      assert.equal(await dialog.getByLabel("Название чата").inputValue(), expected);
      assert.ok(await button("Архивировать чат", dialog).isEnabled());
    });
  };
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
      if ([780, 1920].includes(width)) await page.screenshot({path:join(report, screen + "-" + width + ".png")});
    }
    await page.setViewportSize({ width: 1366, height: 768 });
  };
  try {
    await page.goto(origin);
    await chat.waitFor();
    await expectedMode();
    const send = button("Отправить", chat);
    assert.ok(await send.isDisabled());
    await check(input, "ввести первый вопрос до подключения модели", async () => {
      await rows.filter({ hasText: draft }).waitFor();
      assert.equal(await input.inputValue(), draft);
      assert.ok(await send.isEnabled());
    }, fill(draft));
    await check(send, "Enter без модели открывает настройки и сохраняет черновик", async () => {
      await model.waitFor();
      await hidden(chat);
      assert.equal(await input.inputValue(), draft);
    }, press("Enter"));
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
            window.qaCalls.push({kind: probe ? "probe" : "chat", question, endpoint: args.profile.endpoint, hasKey: !!args.apiKey});
            return { text: probe ? "ОК" : "Сумма по смете 900 ₽.", truncated: false };
          }
          if (cmd === "run_intelligence_analysis") {
            window.qaCalls.push({kind: "analysis", question: args.prompt, endpoint: args.profile.endpoint});
            const items = [{ destination: "procurement", title: "Тестовая закупка", fields: { name: "Поставка ламп", subject: "Поставка ламп" } }];
            return { text: JSON.stringify({ items }), model: "qwen3:4b" };
          }
          throw new Error("Команда вне тестового сценария: " + cmd);
        },
      };
    });
    await check(button("Qwen через Ollama"), "выбрать профиль локальной Qwen", async () => {
      assert.equal(await model.inputValue(), "qwen3:4b");
      assert.equal(await endpoint.inputValue(), local);
      assert.equal(await page.getByLabel("Где работает модель", { exact: true }).inputValue(), "local");
      assert.equal(await page.getByLabel("Протокол подключения", { exact: true }).inputValue(), "ollama");
      assert.equal(await count("probe"), 0);
    });
    await check(apiKey, "ввести временный ключ без запуска запроса", async () => {
      assert.equal(await apiKey.inputValue(), "QA-FIXTURE-ONLY");
      assert.equal(await apiKey.getAttribute("type"), "password");
      assert.equal(await count("probe"), 0);
    }, fill("QA-FIXTURE-ONLY"));
    await check(button("Сохранить подключение"), "сохранить локальную модель без ключа и текста", async () => {
      const profiles = await page.evaluate(() => JSON.parse(localStorage.getItem("sbk-intelligence-connections-v1")));
      assert.equal(profiles.length, 1);
      assert.equal(profiles[0].model, "qwen3:4b");
      assert.equal(profiles[0].endpoint, local);
      assert.doesNotMatch(JSON.stringify(profiles), /QA-FIXTURE-ONLY|apiKey|Тестовый черновик/);
    });
    await connect(local, 1);

    // Check the compact history drawer at a real narrow viewport, then the
    // permanent list and folder search at laptop width.
    await page.setViewportSize({ width: 640, height: 780 });
    const toggle = button("История", chat);
    await toggle.waitFor();
    await hidden(history);
    await check(toggle, "показать историю и сохранённый черновик в узком окне", async () => {
      await rows.filter({ hasText: draft }).waitFor();
      assert.equal(await toggle.getAttribute("aria-expanded"), "true");
    });
    await check(toggle, "свернуть историю и сохранить ввод", async () => {
      await hidden(history);
      assert.equal(await toggle.getAttribute("aria-expanded"), "false");
      assert.equal(await input.inputValue(), draft);
    });
    await page.setViewportSize(viewport);
    await history.waitFor();
    await check(button("＋ Новый чат", chat), "открыть чистую беседу, не потеряв черновик", async () => {
      await heading("Новый чат");
      assert.equal(await input.inputValue(), "");
      assert.ok(await send.isDisabled());
      assert.equal(await rows.count(), 1);
      assert.match(await rows.first().innerText(), /Тестовый черновик/);
    });
    await check(search, "отфильтровать историю до пустого списка", async () => {
      await history.getByText("Совпадений нет", { exact: true }).waitFor();
      assert.equal(await rows.count(), 0);
    }, fill("Несуществующая фраза 123"));
    await check(search, "найти черновик по части текста без учёта регистра", async () => {
      await rows.filter({ hasText: draft }).waitFor();
      assert.equal(await rows.count(), 1);
    }, fill("ЧЕРНОВ"));
    await check(search, "сбросить фильтр и сохранить найденную запись", async () => {
      assert.equal(await search.inputValue(), "");
      assert.equal(await rows.count(), 1);
      assert.match(await rows.first().innerText(), /Тестовый черновик/);
    }, fill(""));

    const create = button("Создать проект", dialog);
    const projectName = dialog.getByLabel("Название проекта");
    await check(button("＋ Новый проект", chat), "открыть форму проекта с пустым названием", async () => {
      await projectName.waitFor();
      assert.equal(await projectName.inputValue(), "");
      assert.ok(await create.isDisabled());
    });
    await check(projectName, "не разрешать создание проекта из пробелов", async () => {
      assert.ok(await create.isDisabled());
      assert.equal(await projectName.inputValue(), "   ");
    }, fill("   "));
    await check(projectName, "ввести название и разблокировать создание", async () => {
      assert.equal(await projectName.inputValue(), project);
      assert.ok(await create.isEnabled());
    }, fill(project));
    await check(create, "создать проект и сделать его текущим", async () => {
      await hidden(dialog);
      await heading(project);
      assert.equal(await button(project, history).getAttribute("aria-current"), "page");
      assert.equal(await rows.count(), 0);
    });

    const sources = button("Источники · 1", chat);
    await check(button("＋ Файлы", chat), "прикрепить синтетическую смету без передачи модели", async () => {
      await sources.waitFor();
      assert.equal(await chat.locator(".iw-chat-attachments li").count(), 1);
      assert.match(await chat.locator(".iw-chat-attachments").innerText(), /Смета\.pdf/);
      assert.equal(await count("chat"), 0);
    });
    await check(sources, "проверить единственный отмеченный файл", async () => {
      await button("Сверить текст", dialog).waitFor();
      assert.equal(await dialog.getByRole("checkbox").count(), 1);
      assert.ok(await dialog.getByRole("checkbox").isChecked());
      assert.match(await dialog.innerText(), /Смета\.pdf/);
    });
    await check(button("Сверить текст", dialog), "сопоставить извлечённый текст с выбранной сметой", async () => {
      await dialog.getByText("Смета QA 900", {exact:true}).waitFor();
      assert.equal(await count("chat"), 0);
    });
    await measure("sources", [[780,560],[1920,1080]]);
    await page.keyboard.press("Escape");
    await hidden(dialog);

    await check(input, "распознать запрос к локальному реестру", async () => {
      await button("Найти в базе", chat).waitFor();
      assert.equal(await count("chat"), 0);
    }, fill("Найди договор №12345"));
    const menu = chat.locator(".iw-chat-tools");
    await check(menu.locator("summary"), "открыть меню и проверить защиту локального запроса", async () => {
      await button("Подготовить КП", chat).waitFor();
      assert.ok(await button("Подготовить КП", chat).isDisabled());
      assert.ok(await button("Подготовить закупку", chat).isDisabled());
      assert.equal(await count("analysis"), 0);
    });
    await page.keyboard.press("Escape");
    await hidden(menu.locator(".iw-chat-menu-body"));
    await check(input, "заменить команду поиска вопросом по смете", async () => {
      await send.waitFor();
      assert.equal(await input.inputValue(), question);
      assert.ok(await send.isEnabled());
    }, fill(question));
    await check(send, "отправить вопрос и выбранный текст ровно один раз", async () => {
      await chat.getByText(answer, {exact:true}).waitFor();
      await input.waitFor();
      assert.equal(await count("chat"), 1);
      const sent = await page.evaluate(() => window.qaCalls.find(c => c.kind === "chat"));
      assert.equal(sent.endpoint, local);
      assert.ok(sent.question.includes(question) && sent.question.includes("Смета QA 900"));
      assert.ok(!sent.question.includes("/synthetic/"));
      assert.equal(await input.inputValue(), "");
      assert.equal(await chat.locator(".iw-chat-exchange").count(), 1);
    });
    await measure("chat");
    await openActions(question);
    await check(dialog.getByLabel("Название чата"), "подготовить новое имя чата", async () => {
      assert.equal(await dialog.getByLabel("Название чата").inputValue(), title);
      assert.ok(await button("Переименовать", dialog).isEnabled());
    }, fill(title));
    await check(button("Переименовать", dialog), "сменить название в заголовке и истории", async () => {
      await hidden(dialog);
      await heading(title);
      await rows.filter({ hasText: title }).waitFor();
      assert.equal(await rows.count(), 1);
    });
    await openActions(title);
    await check(button("Архивировать чат", dialog), "убрать чат только из активных", async () => {
      await hidden(dialog);
      await heading(project);
      assert.equal(await rows.count(), 0);
    });
    await check(button("Архив чатов", chat), "найти в архиве прежний ответ без поля ввода", async () => {
      await heading(title);
      await chat.getByText(answer, {exact:true}).waitFor();
      await button("Вернуть из архива", chat).waitFor();
      await hidden(input);
    });
    await check(button("Вернуть из архива", chat), "вернуть беседу в исходный проект", async () => {
      await input.waitFor();
      await heading(title);
      assert.equal(await button(project, history).getAttribute("aria-current"), "page");
      assert.equal(await rows.count(), 1);
      await chat.getByText(answer, {exact:true}).waitFor();
    });
    await check(button("Настроить подключение"), "показать параметры выбранного локального профиля", async () => {
      await settings.waitFor();
      assert.equal(await endpoint.inputValue(), local);
      assert.equal(await model.inputValue(), "qwen3:4b");
      assert.ok(await button("Свернуть подключение").isVisible());
    });
    const scope = page.getByLabel("Где работает модель", { exact: true });
    await check(scope, "сменить сервис, сбросить проверку модели и временный ключ", async () => {
      assert.equal(await scope.inputValue(), "external");
      assert.equal(await apiKey.inputValue(), "");
      assert.equal(await page.locator(".iw-model-connected").count(), 0);
    }, c => c.selectOption("external"));
    await check(endpoint, "ввести адрес тестового сервиса без автоматических запросов", async () => {
      assert.equal(await endpoint.inputValue(), remote);
      assert.equal(await count("probe"), 1);
      assert.equal(await count("chat"), 1);
    }, fill(remote));
    await connect(remote, 2);
    await check(button("Повторить", chat), "запросить согласие на повтор с тем же документом у другого сервиса", async () => {
      await dialog.waitFor();
      const warning = await dialog.innerText();
      assert.ok(warning.includes(remote));
      assert.ok(warning.includes("Смета.pdf"));
      assert.equal(await count("chat"), 1);
    });
    await measure("consent", [[780,560],[1920,1080]]);
    await check(button("Отмена", dialog), "отменить передачу и сохранить копию вопроса", async () => {
      await hidden(dialog);
      assert.equal(await input.inputValue(), question);
      assert.equal(await count("chat"), 1);
      assert.equal(await rows.count(), 2);
    });
    const analysis = page.locator(".iw-task-tools");
    const prepare = page.locator(".iw-task .iw-actions > button.primary");
    const sourceName = page.locator("#iw-source-name");
    const sourceText = page.locator("#iw-source-text");
    const addText = button("Добавить текст", analysis);
    const sourceCheckbox = analysis.getByLabel("Отправить источник Извещение", { exact: true });
    await check(button("Разбор документов"), "открыть разбор с учётом режима доступа", async () => {
      await analysis.waitFor();
      await hidden(chat);
      assert.ok(await prepare.isDisabled());
      assert.equal(await analysis.getByText(/Можно подготовить и проверить данные/).isVisible(), !editor);
    });
    await check(page.locator(".iw-text-entry summary"), "раскрыть ввод источника", async () => {
      await sourceName.waitFor();
      await sourceText.waitFor();
      assert.ok(await addText.isDisabled());
    });
    await check(sourceName, "задать название без добавления пустого источника", async () => {
      assert.equal(await sourceName.inputValue(), "Извещение");
      assert.ok(await addText.isDisabled());
    }, fill("Извещение"));
    await check(sourceText, "ввести предмет закупки и разрешить добавление", async () => {
      assert.equal(await sourceText.inputValue(), "Поставка ламп");
      assert.ok(await addText.isEnabled());
      assert.equal(await count("analysis"), 0);
    }, fill("Поставка ламп"));
    await check(addText, "добавить один источник и проверить его содержимое", async () => {
      await sourceCheckbox.waitFor();
      assert.ok(await sourceCheckbox.isChecked());
      assert.equal(await analysis.locator(".iw-source-list > li").count(), 1);
      assert.equal(await analysis.locator('.iw-source-list textarea').inputValue(), "Поставка ламп");
      assert.equal(await sourceText.inputValue(), "");
    });
    await check(button("Добавить результат: Карточка закупки"), "выбрать только закупку, дождаться выбора способа", async () => {
      const selected = analysis.locator(".iw-task-goal-selected li");
      await selected.waitFor();
      assert.equal(await selected.count(), 1);
      assert.match(await selected.innerText(), /Карточка закупки/);
      assert.ok(await prepare.isDisabled());
    });
    const method = page.getByLabel("Подготовка с ИИ", {exact:true});
    await check(method, "включить разбор с ИИ без немедленной отправки", async () => {
      assert.ok(await method.isChecked());
      assert.ok(await prepare.isEnabled());
      assert.match(await prepare.innerText(), /Подготовить карточку закупки/);
      assert.equal(await count("analysis"), 0);
    }, c => c.check());
    await measure("analysis");
    await check(prepare, "проверить адрес сервиса и состав запроса до отправки", async () => {
      await button("Отправить запрос", dialog).waitFor();
      const warning = await dialog.innerText();
      assert.ok(warning.includes(remote));
      assert.match(warning, /источников \(1\)/);
      assert.equal(await count("analysis"), 0);
    });
    const card = page.locator('.iw-card[data-destination="procurement"]');
    await check(button("Отправить запрос", dialog), "получить одну карточку с выбранным предметом без записи в базу", async () => {
      await hidden(dialog);
      await card.waitFor();
      assert.equal(await card.count(), 1);
      assert.equal(await count("analysis"), 1);
      const request = await page.evaluate(() => window.qaCalls.find(c => c.kind === "analysis"));
      assert.equal(request.endpoint, remote);
      assert.ok(request.question.includes("Поставка ламп"));
      assert.doesNotMatch(request.question, /Смета QA 900|Тестовый черновик/);
      assert.equal(await card.locator('[id$="-subject"]:is(input,textarea)').inputValue(), "Поставка ламп");
      if (!editor) {
        const open = button("Открыть черновик: Закупки", card);
        await open.waitFor();
        assert.ok(await open.isDisabled());
      }
      assert.equal(await page.evaluate(() => localStorage.getItem("sbk-tools:records:procurement")), null);
    });
    await page.reload();
    await chat.getByText(title, { exact:true }).first().waitFor();
    await expectedMode();
    await check(button("Чаты", chat), "после перезагрузки открыть черновик вне проекта", async () => {
      await page.waitForFunction(value => document.querySelector(".iw-chat-composer textarea")?.value === value, draft);
      assert.equal(await input.inputValue(), draft);
      assert.equal(await rows.count(), 1);
      assert.equal(await button("Чаты", chat).getAttribute("aria-current"), "page");
    });
    assert.deepEqual(errors, []);
    console.log("AI UI passed", mode, "verified actions", results.filter(r => r[1] === mode).length);
  } catch (error) {
    await page.screenshot({path:join(report, "failure.png")}).catch(() => {});
    throw error;
  } finally {
    writeFileSync(join(report, "layout.json"), JSON.stringify({ errors, measurements }, null, 2));
    await page.close();
  }
}

try {
  for (const editor of [false, true]) {
    try { await run(editor); }
    catch (error) {
      console.error("AI UI", editor ? "editor" : "viewer", String(error.stack || error).slice(0, 1300));
      failures.push(editor ? "editor" : "viewer");
    }
  }
  assert.deepEqual(failures, []);
} finally {
  emitQa("QA_VERIFIED", results);
  await browser.close();
}
