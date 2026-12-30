// Isolated Vite preview. Synthetic personnel records only. File-dialog and
// attachment metadata fixtures stay in this browser context, never in the app.
import { collectInteractions, emitQa } from "./interaction_probe.mjs";
import { createRequire } from "node:module";
import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";

const { chromium } = createRequire(import.meta.url)("playwright");
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true });
const viewport = { width: 1366, height: 768 };
const results = [], failures = [];
const firstName = "Александровский Анатолий", lastName = "Ярцев Василий";
const key = "sbk-tools:records:staff";
const btn = (root, name) => root.getByRole("button", { name, exact: true });
const hidden = locator => locator.waitFor({ state: "hidden" });
const press = value => control => control.press(value);
const fill = value => control => control.fill(value);
const choose = value => control => control.selectOption({ value });

// Replace only file-system boundaries unavailable in the browser. The CSV parser,
// field mapping, import review, versioning, filters and storage remain unmodified.
async function preview(page, editor) {
  await page.route(/\/src\/lib\/(files|storage)\.ts(?:\?.*)?$/, async route => {
    const response = await route.fetch();
    let body = await response.text();
    const before = (name, code) => {
      const match = new RegExp("async function " + name + "\\([^)]*\\)\\s*\\{");
      assert.ok(match.test(body), "Missing Vite preview boundary: " + name);
      body = body.replace(match, header => header + "\n" + code + "\n");
    };
    if (new URL(route.request().url()).pathname.endsWith("/storage.ts")) {
      if (!editor) body = body.replace("editor: true,", "editor: false,");
      if (editor) {
        before("readTextFile", 'if (arguments[0] === "qa-staff.csv") return window.qaStaffCsv;');
        before("copyAttachment", 'if (arguments[0] === "qa-proof.pdf" && arguments[1] === "staff") return { fileName:"qa-proof.pdf", mimeType:"application/pdf", sizeBytes:128, relativePath:"attachments/staff/" + arguments[2] + "/qa-proof.pdf", sha256:"a".repeat(64) };');
      }
    } else if (editor) {
      before("chooseOpenPath", 'if (arguments[0] === "Импорт кадров" && window.qaStaffCsv) return "qa-staff.csv"; if (arguments[0] === "Выберите подтверждающий документ") return "qa-proof.pdf";');
    }
    await route.fulfill({ response, body });
  });
  await page.goto("http://127.0.0.1:1428");
  await page.locator(".sidebar").waitFor();
  await page.evaluate(async ({ key, firstName, lastName }) => {
    const { emptyStaff, emptyStaffDocument, emptyOrganizationalAssignment } = await import("/src/modules/staff/types.ts");
    const rows = [firstName, lastName].map((fullName, i) => ({
      id: crypto.randomUUID(), title: fullName, archived: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      payload: {
        ...emptyStaff(), fullName, disclosureAllowed: Boolean(i), grade: i ? "Старший" : "", skills: i ? ["Анализ"] : [],
        organizationalAssignments: [{
          ...emptyOrganizationalAssignment(), legalEntity: i ? "Пример" : "Тест", department: i ? "ИТ" : "Аудит",
          position: i ? "Эксперт" : "Аналитик", engagementType: i ? "Штат" : "Трудовой договор",
          status: "Работает", startDate: i ? "2023-01-01" : "",
        }],
        documents: [{ ...emptyStaffDocument(), name: i ? "CISA" : "CISSP", issuedDate: "2027-01-01",
          expiresDate: i ? "2028-02-28" : "2028-02-29", seriesNumber: "QA-" + (i + 1) }],
      },
    }));
    localStorage.setItem(key, JSON.stringify(rows));
    localStorage.setItem("sbk-tools:last-tool", "staff");
  }, { key, firstName, lastName });
  await page.reload();
}

async function run(editor) {
  const page = await browser.newPage({ viewport, locale: "ru-RU", timezoneId: "Europe/Moscow" });
  await collectInteractions(page);
  page.setDefaultTimeout(9000);
  const errors = [];
  page.on("pageerror", e => errors.push(String(e)));
  const mode = editor ? "Режим редактора" : "Режим просмотра";
  const registry = page.locator(".staff-list");
  const table = registry.locator(".registry-staff-table");
  const rows = table.locator("tbody tr:not(.department-group-row)");
  const names = () => rows.locator(".sticky-cell strong").allTextContents();
  const toolbar = registry.locator(".registry-toolbar");
  const dialog = name => page.getByRole("dialog", { name, exact: true });
  const card = dialog("Карточка человека");
  const certs = registry.locator(".staff-certs");
  const certNames = () => certs.locator("tbody tr td:first-child > button").allTextContents();
  const read = () => page.evaluate(k => JSON.parse(localStorage.getItem(k)), key);
  const count = () => registry.locator('[data-tone="amber"] strong').innerText();
  const ready = async () => {
    await rows.nth(1).waitFor();
    assert.equal(await page.locator(".workspace-access-chip strong").innerText(), mode);
    assert.equal(await page.locator(".page-symbol").getAttribute("data-tool"), "staff");
  };
  // Capture identity before interaction. Never log a result on an attempted click alone.
  async function check(control, action, post, execute = c => c.click()) {
    const identity = await control.evaluate(e => window.qaTarget(e));
    assert.deepEqual(identity.slice(0, 2), ["staff", mode]);
    const size = page.viewportSize();
    console.log("Staff", mode, identity[4].slice(0, 55), action);
    await execute(control);
    await post();
    assert.deepEqual(errors, []);
    results.push([...identity, action, size.width, size.height]);
  }
  const details = async (container, open) => {
    const summary = container.locator(":scope > summary");
    assert.equal(await container.evaluate(e => e.open), !open);
    await check(summary, open ? "раскрыть" : "свернуть", async () => {
      assert.equal(await container.evaluate(e => e.open), open);
      assert.equal(await container.locator(":scope > :not(summary)").first().isVisible(), open);
    }, press("Enter"));
  };
  const showCerts = async () => check(btn(registry, "Сертификаты"), "список сертификатов", async () => {
    await certs.waitFor();
    assert.equal(await table.count(), 0);
    assert.deepEqual((await certNames()).sort(), ["CISA","CISSP"]);
  });
  const showPeople = async () => check(btn(registry, "Люди"), "вернуться к сотрудникам", async () => {
    await table.waitFor();
    assert.deepEqual((await names()).sort(), [firstName,lastName]);
    assert.equal(await certs.count(), 0);
  });
  const data = await (async () => {
    await page.clock.setFixedTime(new Date("2028-02-29T10:00:00Z"));
    await preview(page, editor);
    await ready();
    assert.equal(await count(), "1");
    return read();
  })();

  async function columns() {
    const fields = [
      ["ФИО","ФИО"], ["Юрлицо","Юрлицо"], ["Отдел","Отдел"], ["Должность","Должность / роль"],
      ["Основание","Основание"], ["Статус","Статус"], ["Квалификация","Квалификация"],
      ["Документы","Самый срочный документ"], ["Полнота карточки","Полнота карточки"],
    ];
    const headings = () => table.locator(".sortable-header > span:first-child").allTextContents();
    const full = fields.map(([, title]) => title);
    const compact = [full[0], full[3], full[4], full[8]];
    await check(btn(registry, "Подробно"), "все 9 столбцов", async () => {
      assert.deepEqual(await headings(), full);
      await rows.first().getByText(/Не подтверждена дата начала/).waitFor();
    });
    for (const [width, height] of [[1600, 900], [1220, 800], [1024, 650], [780, 560]]) {
      await page.setViewportSize({ width, height });
      const dimensions = await rows.first().evaluate(async row => {
        await document.fonts.ready;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const info = row.querySelector("td:nth-child(7) > small");
        const name = row.querySelector(".sticky-cell strong");
        const range = document.createRange();
        range.selectNodeContents(name);
        return { separate: getComputedStyle(info).display === "block", lines: range.getClientRects().length, overflow: name.scrollWidth - name.clientWidth };
      });
      assert.ok(dimensions.separate, "Статус и причина слились при ширине " + width);
      assert.ok(dimensions.lines <= 2 && dimensions.overflow <= 1, "Перенос ФИО при ширине " + width + " " + JSON.stringify(dimensions));
    }
    await page.setViewportSize(viewport);
    const options = registry.locator(".registry-display-options details");
    await details(options, true);
    for (const [label, heading] of fields) {
      const box = options.getByRole("checkbox", { name: label, exact: true });
      assert.equal(await box.isChecked(), true);
      if (label === "ФИО") {
        assert.equal(await box.isDisabled(), true);
        await check(box, "щелчок по недоступному флажку не скрывает ФИО", async () => {
          assert.equal(await box.isDisabled(), true);
          assert.equal(await box.isChecked(), true);
          assert.deepEqual(await headings(), full);
        }, async c => {
          // A locator click waits for disabled controls to become enabled. Send
          // a real pointer click only if this checkbox is under the pointer.
          await c.scrollIntoViewIfNeeded();
          const point = await c.evaluate(e => {
            const r = e.getBoundingClientRect();
            const x = r.x + r.width / 2, y = r.y + r.height / 2;
            return document.elementFromPoint(x, y) === e ? { x, y } : null;
          });
          assert.ok(point, "Флажок ФИО перекрыт");
          await page.mouse.click(point.x,point.y);
        });
        continue;
      }
      for (const show of [false,true]) await check(box, show ? "вернуть столбец" : "скрыть столбец", async () => {
        assert.equal(await box.isChecked(), show);
        assert.deepEqual(await headings(), show ? full : full.filter(h => h !== heading));
        assert.equal(await rows.first().locator("td").count(), (show ? full.length : full.length - 1) + 2);
      }, press("Space"));
    }
    await details(options, false);
    const onDay = toolbar.locator('input[type=date]');
    for (const day of ["2022-12-31","2028-02-29"]) await check(onDay, "проверить начало назначения", async () => {
      assert.equal(await onDay.inputValue(), day);
      const row = rows.filter({ hasText:lastName });
      assert.match(await row.innerText(), day.startsWith("2022") ? /Назначение начнётся позже/ : /Штат подтверждён на дату/);
    }, fill(day));
    await check(btn(registry, "Кратко"), "вернуть 4 основных столбца", async () => assert.deepEqual(await headings(),compact));
    for (let i=0; i<compact.length; i++) {
      const sort = table.locator(".sortable-header").nth(i);
      for (const ascending of [true,false]) await check(sort, ascending ? "по возрастанию" : "Enter, по убыванию", async () => {
        const direction = ascending ? "ascending" : "descending";
        assert.equal(await sort.evaluate(e => e.closest("th").getAttribute("aria-sort")), direction);
        assert.equal(await table.locator('.sortable-header[aria-pressed=true]').count(),1);
        assert.deepEqual(await names(), ascending ? [firstName,lastName] : [lastName,firstName]);
      }, press("Enter"));
    }
  }

  async function filters() {
    const input = toolbar.getByPlaceholder("ФИО, юрлицо, сертификат или номер");
    for (const [query, expected] of [["CISSP",[firstName]],["НетСовпаденийQA",[]],["",[firstName,lastName]]]) {
      await check(input, query ? "отбор списка сотрудников" : "очистить поиск", async () => {
        assert.deepEqual((await names()).sort(), expected);
      }, fill(query));
    }
    const extra = toolbar.locator(".registry-extra-filters");
    await details(extra, true);
    const select = label => toolbar.getByRole("combobox",{ name:label, exact:true });
    const set = (label, value, expected) => check(select(label), value ? "проверить отбор" : "снять условие", async () => {
      assert.equal(await select(label).inputValue(),value);
      assert.deepEqual((await names()).sort(), expected);
    }, choose(value));
    for (const [label,value,expected] of [
      ["Юрлицо","Пример",[lastName]], ["Отдел","Аудит",[firstName]], ["Основание","Штат",[lastName]],
      ["Статус","Кандидат",[]], ["Документы","expired",[lastName]], ["Документы","expiring",[firstName]],
      ["Документы","unlimited",[]], ["Документы","no-document",[]],
    ]) {
      await set(label, value, expected);
      await set(label, "", [firstName,lastName]);
    }
    await set("Юрлицо","Тест",[firstName]);
    await set("Отдел","ИТ",[]);
    await check(btn(registry, "Сбросить всё"), "снять противоречивые фильтры", async () => {
      assert.deepEqual((await names()).sort(), [firstName,lastName]);
      assert.equal(await select("Юрлицо").inputValue(), "");
      assert.equal(await select("Отдел").inputValue(), "");
    });
    await details(extra, false);
    assert.deepEqual(await read(), data);
  }

  async function selection() {
    const exportFrom = name => btn(toolbar, name);
    const menu = dialog("Экспорт кадров");
    const empty = exportFrom("Экспорт (0)");
    await check(empty, "открыть без отмеченных строк", async () => {
      await menu.waitFor();
      assert.match(await menu.innerText(), /Отметьте нужные строки/);
      assert.equal(await menu.locator('[role=group] button:disabled').count(), 3);
      assert.equal(await menu.locator(".registry-export-transfer").count(), Number(editor));
    });
    const closeExport = () => check(btn(menu,"Закрыть окно «Экспорт кадров»"),"вернуться в реестр", () => hidden(menu));
    await closeExport();
    const all = table.getByRole("checkbox", { name:"Выбрать все найденные кадровые карточки", exact:true });
    const checkedNames = () => rows.filter({has:page.locator('input:checked')}).locator(".sticky-cell strong").allTextContents();
    for (const checked of [true,false]) await check(all, checked ? "выбрать всех" : "снять выбор", async () => {
      assert.equal(await all.isChecked(),checked);
      assert.deepEqual((await checkedNames()).sort(), checked ? [firstName,lastName] : []);
      assert.ok(await exportFrom(checked ? "Экспорт (2)" : "Экспорт (0)").isVisible());
    }, press("Space"));
    const one = table.getByRole("checkbox", { name:"Выбрать сотрудника "+lastName, exact:true });
    await check(one,"отметить только одну строку",async () => {
      assert.deepEqual(await checkedNames(), [lastName]);
      assert.equal(await all.evaluate(e => e.indeterminate), true);
    },press("Space"));
    await check(exportFrom("Экспорт (1)"),"выгрузка одного сотрудника",async () => {
      await menu.waitFor();
      assert.equal(await menu.locator('[role=group] button:enabled').count(), 3);
    });
    await details(menu.locator(".registry-export-contents"), true);
    assert.deepEqual(await menu.locator("ul li strong").allTextContents(),[lastName]);
    let download;
    await check(btn(menu,"Таблица CSV"),"скачать и перечитать одну строку CSV",async () => {
      const file = await download;
      const csv = await readFile(await file.path(), "utf8");
      const parsed = await page.evaluate(async text => (await import("/src/lib/csv.ts")).parseCsv(text),csv);
      assert.equal(parsed.length,2);
      assert.deepEqual(parsed[1].slice(0,6),[lastName,"Пример","ИТ","Эксперт","Штат","Работает"]);
      assert.ok(!csv.includes(firstName));
    },async c => {
      download = page.waitForEvent("download");
      await c.click();
    });
    await closeExport();
    await check(btn(toolbar,"Снять выбор (1)"),"очистить выбор сотрудника",async () => {
      assert.deepEqual(await checkedNames(),[]);
      assert.equal(await all.evaluate(e => e.indeterminate), false);
    });
    const picker = dialog("Подбор кадров под закупку");
    await check(btn(toolbar,"Подбор под закупку"),"открыть подбор под закупку",async () => {
      await picker.waitFor();
      assert.equal(await btn(picker,"Excel").isDisabled(),true);
      assert.equal(await btn(picker,"ZIP · выбранные файлы (0)").isDisabled(),true);
    });
    const keywords = picker.getByPlaceholder("аудит, информационная безопасность, ISO 27001…");
    await check(keywords,"подбор по сертификату с учётом разрешения",async () => {
      assert.match(await picker.locator(".import-summary strong").innerText(),/карточкам · 1 · можно раскрывать · 1 · выбрано · 0/);
      assert.match(await picker.locator(".staff-picker-results tbody").innerText(), /Ярцев/);
    },fill("CISA"));
    await check(btn(picker,"Выбрать разрешённых"),"доступность выгрузки подбора",async () => {
      assert.equal(await btn(picker,"Excel").isEnabled(),true);
      assert.equal(await btn(picker,"ZIP · выбранные файлы (0)").isDisabled(),true);
      assert.match(await picker.locator(".import-summary strong").innerText(),/выбрано · 1/);
    });
    await check(btn(picker,"Сбросить всё"),"сбросить запрос и условия",async () => {
      assert.equal(await keywords.inputValue(),"");
      assert.equal(await picker.locator(".staff-filter-chips button").count(),1);
    });
    await check(btn(picker,"Закрыть"),"вернуться без записи",async () => {
      await hidden(picker);
      assert.deepEqual(await read(),data);
    });
  }

  async function certificates() {
    await showCerts();
    const both = ["CISA","CISSP"];
    const group = async (label,expected) => {
      const control = btn(certs,label+" · "+expected.length);
      await check(control,"отбор владельцев и сертификатов",async () => {
        assert.equal(await control.getAttribute("aria-pressed"),"true");
        assert.deepEqual((await certNames()).sort(),expected);
        if (!expected.length) assert.match(await certs.getByRole("status").innerText(),/Совпадения скрыты/);
      });
    };
    await group("Числится в штате",both);
    await group("Штат подтверждён на дату",["CISA"]);
    assert.match(await certs.locator("tbody").innerText(),/Ярцев/);
    await group("Назначение на сверку",["CISSP"]);
    await group("Действуют",["CISSP"]);
    assert.match(await certs.locator("tbody").innerText(),/Александровский/);
    const onDay = certs.locator('input[type=date]');
    for (const [day,expected] of [["2028-02-28",both],["2028-03-01",[]],["2028-02-29",["CISSP"]]]) {
      await check(onDay,"контроль срока на границе февраля", async () => {
        assert.equal(await onDay.inputValue(),day);
        assert.deepEqual((await certNames()).sort(),expected);
      },fill(day));
    }
    for (const days of [30,60,90]) await group("До "+days+" дн.",["CISSP"]);
    await group("Нет согласия",["CISSP"]);
    for (const title of ["ГПХ","Совместители","Внешние","Иные юрлица","Есть файл","Готовы к заявке"]) await group(title,[]);
    await check(btn(certs,"Показать все виды"),"вернуть оба вида из пустого результата",async () => {
      assert.deepEqual((await certNames()).sort(),both);
      assert.equal(await btn(certs,"Владельцы · 2").getAttribute("aria-pressed"),"true");
    });
    const kind = certs.getByRole("combobox");
    for (const label of ["CISA","CISSP","Все виды"]) await check(kind,"смена вида сертификата",async () => {
      assert.deepEqual((await certNames()).sort(), label==="Все виды" ? both : [label]);
    },c => c.selectOption({label}));
    if (!editor) {
      const view = dialog("Просмотр: "+firstName);
      await check(btn(certs,"CISSP"),"показать документ без прав записи",async () => {
        await view.waitFor();
        assert.match(await view.locator(".registry-read-document").innerText(), /QA-1/);
        assert.equal(await view.locator("input,textarea,select").count(),0);
      });
      for (const expanded of [true,false]) await check(btn(view,expanded?"Развернуть":"Свернуть"),"изменить размер карточки",async () => {
        assert.equal(await view.evaluate(e=>e.classList.contains("contract-expanded")),expanded);
      });
      await check(btn(view,"Закрыть просмотр"),"вернуться к сертификатам",async () => {
        await hidden(view);
        assert.deepEqual(await read(),data);
      });
    } else {
      await check(btn(certs,"Проверить назначение"),"открыть проблемное назначение",async () => {
        await card.waitFor();
        assert.equal(await card.locator("h2").innerText(),firstName);
        assert.equal(await card.locator('.drawer-tabs .active').innerText(),"Работа");
        assert.equal(await card.locator("input[data-autofocus]").inputValue(),"");
      });
      await check(btn(card,"Закрыть карточку сотрудника"),"закрыть без изменений",async () => {
        await hidden(card);
        assert.deepEqual(await read(),data);
      });
    }
    await showPeople();
  }

  async function chat() {
    const chat = page.locator(".workspace-chat-button");
    assert.equal(await chat.getAttribute("aria-expanded"), "false");
    const before = await names();
    await check(chat,"открыть панель чата без запроса",async () => {
      await page.locator(".iw-chat:visible").first().waitFor();
      assert.equal(await chat.getAttribute("aria-expanded"),"true");
    });
    await check(chat,"вернуться к прежнему списку",async () => {
      assert.equal(await chat.getAttribute("aria-expanded"),"false");
      assert.equal(await page.locator(".iw-chat:visible").count(),0);
      assert.deepEqual(await names(),before);
      assert.deepEqual(await read(),data);
    });
  }

  async function editorCard() {
    const email = card.getByLabel("Email", { exact:true });
    const close = btn(card,"Закрыть карточку сотрудника");
    const save = btn(card,"Сохранить карточку");
    const open = expected => check(btn(registry,"Редактировать сотрудника "+lastName),"открыть выбранного сотрудника",async () => {
      await card.waitFor();
      assert.equal(await card.locator("h2").innerText(),lastName);
      assert.equal(await email.inputValue(),expected);
    });
    await open("");
    await check(email,"отклонить неверный адрес",async () => {
      assert.equal(await email.getAttribute("aria-invalid"),"true");
      assert.ok(await card.locator(".field-error").isVisible());
    },fill("invalid@@example.test"));
    await check(save,"отказ записи, исправление без потери ввода",async () => {
      await card.getByRole("alert").waitFor();
      assert.equal(await email.inputValue(),"invalid@@example.test");
      assert.deepEqual(await read(),data);
    });
    await check(email,"исправить адрес",async () => {
      assert.equal(await email.getAttribute("aria-invalid"),"false");
      assert.equal(await email.inputValue(),"qa@example.test");
    },fill("qa@example.test"));
    const lists = {
      additionalSpecializations: "Дополнительные специализации", competencies: "Ключевые компетенции",
      industries: "Отраслевой опыт", skills: "Навыки",
    };
    const listInput = name => card.getByLabel(name + ", через запятую", { exact:true });
    for (const name of Object.values(lists)) {
      const field = listInput(name);
      await check(field, "набрать два значения и проверить разделитель", async () => {
        assert.equal(await field.inputValue(), "React, SQL");
      }, async input => {
        await input.fill("");
        await input.pressSequentially("React, ");
        assert.equal(await input.inputValue(), "React, ");
        await input.pressSequentially("SQL");
      });
    }
    await check(save,"сохранить и заново прочитать сотрудника", async () => {
      await hidden(card);
      const saved = await read();
      assert.equal(saved.length,2);
      assert.equal(saved[1].payload.email,"qa@example.test");
      for (const key of Object.keys(lists)) assert.deepEqual(saved[1].payload[key], ["React", "SQL"]);
      assert.deepEqual(saved[0],data[0]);
    });
    await page.reload();
    await ready();
    await open("qa@example.test");
    for (const name of Object.values(lists)) assert.equal(await listInput(name).inputValue(), "React, SQL");
    await check(close,"закрыть карточку без изменений",() => hidden(card));
    await check(btn(toolbar,"Добавить человека"),"пустая карточка",async () => {
      await card.waitFor();
      assert.equal(await card.locator("h2").innerText(),"Новый человек");
      assert.equal(await card.getByLabel("ФИО *",{exact:true}).inputValue(),"");
    });
    await check(save,"проверка обязательного ФИО",async () => {
      await card.getByText("Заполните ФИО.").waitFor();
      assert.equal((await read()).length,2);
    });
    const name = card.getByLabel("ФИО *",{exact:true});
    await check(name,"внести черновик с кавычками",async () => {
      assert.match(await card.locator(".registry-save-status").innerText(), /несохранённые изменения/);
      assert.equal(await name.inputValue(),"Тест «Черновик»");
    },fill("Тест «Черновик»"));
    const warning = dialog("Закрыть без сохранения?");
    await check(close,"предупреждение о несохранённом вводе",async () => {
      await warning.waitFor();
      assert.match(await warning.innerText(), /потерять/);
    });
    await check(btn(warning,"Отмена"),"продолжить редактирование",async () => {
      await hidden(warning);
      assert.equal(await name.inputValue(),"Тест «Черновик»");
    });
    await check(btn(card,"Отмена"),"отменить ввод",() => warning.waitFor());
    await check(btn(warning,"Закрыть без сохранения"),"отбросить черновик",async () => {
      await hidden(card);
      assert.equal((await read()).length,2);
      assert.deepEqual((await names()).sort(),[firstName,lastName]);
    });
  }

  async function renewal() {
    const initial = await read();
    await showCerts();
    const open = expected => check(btn(certs,"CISSP"),"переход к конкретной версии сертификата", async () => {
      await card.waitFor();
      assert.equal(await card.locator("h2").innerText(),firstName);
      assert.equal(await card.locator(".drawer-tabs .active").innerText(),"Сертификаты");
      assert.equal(await card.locator('input[data-autofocus]').inputValue(),"CISSP");
      assert.equal(await expiry.inputValue(),expected);
    });
    const expiry = card.locator('.collapsible-editor-content:not([hidden]) input[aria-label="Срок действия"]');
    const save = btn(card,"Сохранить карточку");
    await open("2028-02-29");
    await check(btn(card,"Добавить файл"),"прикрепить тестовые метаданные PDF, без нативного диалога",async () => {
      await btn(card,"Заменить файл").waitFor();
      assert.match(await card.innerText(), /qa-proof\.pdf/);
      assert.deepEqual(await read(),initial);
    });
    await check(save,"записать ссылку на вложение в предпросмотре",async () => {
      await hidden(card);
      const updated = await read();
      const docs = updated[0].payload.documents;
      assert.equal(docs.length,1);
      assert.equal(docs[0].relativePath,"attachments/staff/"+updated[0].id+"/qa-proof.pdf");
      assert.equal(docs[0].disclosureBlocked,true);
      assert.deepEqual(updated[1],initial[1]);
      await btn(certs,"Есть файл · 1").waitFor();
    });
    const before = await read();
    await open("2028-02-29");
    const remove = btn(card, "Удалить документ CISSP");
    const respond = accept => async control => {
      const [message] = await Promise.all([
        page.waitForEvent("dialog", { timeout: 5000 }).then(async prompt => {
          const question = prompt.message();
          if (accept) await prompt.accept();
          else await prompt.dismiss();
          assert.equal(prompt.type(), "confirm");
          return question;
        }),
        control.click(),
      ]);
      assert.match(message, /Удалить запись «CISSP»/);
    };
    await check(remove, "отмена удаления сохраняет сертификат с вложением", async () => {
      assert.equal(await expiry.inputValue(), "2028-02-29");
      assert.match(await card.innerText(), /qa-proof\.pdf/);
      assert.deepEqual(await read(), before);
    }, respond(false));
    await check(remove, "подтверждение меняет лишь несохранённую карточку", async () => {
      await hidden(remove);
      assert.deepEqual(await read(), before);
    }, respond(true));
    await page.reload();
    await ready();
    await showCerts();
    await open("2028-02-29");
    assert.match(await card.innerText(), /qa-proof\.pdf/);
    await check(expiry,"продлить сертификат, не подменяя прежний документ",async () => {
      assert.equal(await expiry.inputValue(),"2030-10-25");
      assert.match(await card.innerText(), /Продление сохранится как новая версия/);
      assert.deepEqual(await read(),before);
    },fill("2030-10-25"));
    await check(save,"сохранить продление и исключить прошлый срок из списка",async () => {
      await hidden(card);
      const stored = await read();
      const docs = stored[0].payload.documents;
      assert.equal(docs.length,2);
      assert.deepEqual(docs[0],before[0].payload.documents[0]);
      assert.equal(docs[1].renewalOf,docs[0].id);
      assert.equal(docs[1].expiresDate,"2030-10-25");
      assert.equal(docs[1].relativePath,undefined);
      assert.equal(docs[1].disclosureBlocked,true);
      assert.deepEqual(stored[1],before[1]);
      await certs.locator("tbody").getByText("до 25.10.2030",{exact:true}).waitFor();
      assert.doesNotMatch(await certs.locator("tbody").innerText(),/29\.02\.2028/);
      assert.equal(await count(),"0");
    });
    await page.reload();
    await ready();
    assert.equal(await count(),"0");
    const search = toolbar.getByPlaceholder("ФИО, юрлицо, сертификат или номер");
    await check(search,"заново отобрать продлённый документ",async () => {
      assert.deepEqual(await names(),[firstName]);
    },fill("CISSP"));
    await check(btn(registry,"Сертификаты"),"проверить версию после перезагрузки",async () => {
      await certs.waitFor();
      assert.deepEqual(await certNames(),["CISSP"]);
      const body = await certs.locator("tbody").innerText();
      assert.match(body,/25\.10\.2030/);
      assert.doesNotMatch(body,/29\.02\.2028/);
    });
    await check(btn(certs,"До 30 дн. · 0"),"старый срок не попадает в ближайшие 30 дней",async () => {
      assert.deepEqual(await certNames(),[]);
      assert.match(await certs.getByRole("status").innerText(),/Совпадения скрыты/);
    });
    await check(btn(certs,"Действуют · 1"),"только действующая версия",async () => {
      assert.deepEqual(await certNames(),["CISSP"]);
      assert.match(await certs.locator("tbody").innerText(),/25\.10\.2030/);
    });
    await open("2030-10-25");
    await check(btn(card,"Все файлы"),"историческое вложение в карточке",async () => {
      assert.deepEqual(await card.locator(".file-list strong").allTextContents(),["qa-proof.pdf"]);
    });
    await check(btn(card,"Закрыть карточку сотрудника"),"возврат к выбранной версии",async () => {
      await hidden(card);
      assert.deepEqual(await certNames(),["CISSP"]);
    });
  }

  async function imports() {
    const initial = await read();
    const name = "Учебная карточка QA";
    const csv = "ФИО;Юрлицо;Отдел;Должность;Email\r\n" + name + ";Пример;ИТ;Аудитор;qa1@example.test";
    const start = async (update, value) => {
      const review = dialog(update ? "Проверка обновления кадров" : "Проверка импорта кадров");
      await page.evaluate(content => {window.qaStaffCsv = content;},value);
      await check(btn(toolbar,update ? "Обновить из файла" : "Добавить из файла"),"предпросмотр тестового CSV, выбор файла имитирован",async () => {
        await review.waitFor();
        assert.match(await review.innerText(),/Всего: 1 · готовы: 1/);
        assert.equal(await review.locator("footer .primary").isEnabled(),true);
      });
      return review;
    };
    const first = await start(false,csv);
    await check(btn(first,"Отмена"),"отменить импорт до записи",async () => {
      await hidden(first);
      assert.deepEqual(await read(),initial);
    });
    const add = await start(false,csv);
    await check(add.locator("footer .primary"),"записать одну строку CSV",async () => {
      await hidden(add);
      await rows.filter({hasText:name}).waitFor();
      const result = await read();
      assert.equal(result.length,initial.length+1);
      assert.deepEqual(result.slice(1),initial);
      assert.equal(result[0].payload.email,"qa1@example.test");
    });
    const previous = (await read())[0];
    const update = await start(true,"ФИО;Email\r\n"+name+";qa2@example.test");
    await check(update.locator("footer .primary"),"обновить по ФИО без дублирования",async () => {
      await hidden(update);
      const result = await read();
      assert.equal(result.length,initial.length+1);
      assert.equal(result[0].id,previous.id);
      assert.equal(result[0].payload.email,"qa2@example.test");
      assert.deepEqual(result[0].payload.organizationalAssignments,previous.payload.organizationalAssignments);
      assert.deepEqual(result.slice(1),initial);
    });
  }

  try {
    const stages = [columns,filters,certificates,selection,chat];
    if (editor) stages.push(editorCard,renewal,imports);
    for (const stage of stages) {
      // Reset transient view state before each independent scenario. No production profile is used.
      await page.reload();
      await ready();
      try {
        await stage();
        if (!editor) assert.deepEqual(await read(),data);
      } catch (error) {
        console.error(mode,stage.name,String(error).slice(0,1000));
        failures.push(mode+" / "+stage.name);
      }
    }
    assert.deepEqual(errors,[]);
  } finally {
    await page.close();
  }
}

try {
  for (const editor of [false,true]) await run(editor);
  assert.deepEqual(failures,[]);
  console.log("Staff UI: verified interactions",results.length);
} finally {
  emitQa("QA_VERIFIED",results);
  await browser.close();
}
