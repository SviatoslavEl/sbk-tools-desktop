// Isolated preview only. Fail the write boundary after normal validation.
import { strict as assert } from "node:assert";

const staffKey = "sbk-tools:records:staff";
const directoryKey = "sbk-tools:draft:contract-experience:company-directory-v1";
const writeError = "QA-IO. Общая папка недоступна. Проверьте подключение и повторите сохранение.";
const entries = {
  procurement: {
    key: "sbk-tools:records:procurement", name: "Учебная заявка 001", table: ".procurement-overview-table",
    adapter: "saveRecord", command: "Enter", dialog: "Учебная заявка 001",
    value: "QA-предмет", save: "Сохранить закупку",
  },
  company: {
    key: directoryKey, name: "АО «Учебная организация»", table: ".registry-counterparties-table",
    adapter: "updateContractsAndCompanyDirectoryAtomic", command: "Space", dialog: "Карточка компании",
    field: "Адрес", value: "QA-адрес", save: "Сохранить компанию",
  },
  staff: {
    key: staffKey, name: "Тестовый Александр", table: ".registry-staff-table",
    adapter: "saveRecord", command: "Enter", dialog: "Карточка человека",
    field: "Email", value: "qa@example.test", save: "Сохранить карточку",
  },
};

export async function setupRegistry(page, kind) {
  const { key, name, adapter } = entries[kind];
  if (kind === "procurement") {
    await page.goto("http://127.0.0.1:1428");
    await page.evaluate(async ({ key, name }) => {
      const { emptyProcurement } = await import("/src/modules/procurement/types.ts");
      const payload = { ...emptyProcurement(), name, customer:"Заказчик 1", subject:"Аудит 1", nmc:100000,
        platform:"Север", submissionDeadline:"2027-01-30" };
      const at = new Date().toISOString();
      localStorage.setItem("sbk-tools:last-tool", "procurement");
      localStorage.setItem(key, JSON.stringify([{id:"qa-bid", title:name, payload, archived:false, createdAt:at, updatedAt:at}]));
    }, {key, name});
  } else await page.addInitScript(({ kind, key, name }) => {
    if (location.origin !== "http://127.0.0.1:1428") return;
    const now = new Date().toISOString();
    const row = { id: "qa-" + kind, archived: false, createdAt: now, updatedAt: now };
    localStorage.setItem("sbk-tools:last-tool", kind === "staff" ? "staff" : "counterparties");
    localStorage.setItem("sbk-tools:records:contract-experience", "[]");
    if (kind === "staff") {
      const job = {
        id: "qa-job", legalEntity: "Тест", department: "ИТ", position: "Аналитик", isPrimary: true,
        engagementType: "Трудовой договор", engagementOther: "", status: "Работает", startDate: "2025-01-01",
        endDate: "", basisNumber: "", notes: "",
      };
      const payload = { fullName: name, email: "", documents: [], organizationalAssignments: [job] };
      localStorage.setItem(key, JSON.stringify([{ ...row, title: name, payload }]));
    } else {
      const company = { ...row, name, scope: "external", source: "manual", inn: "0000000019",
        kpp: "771001000", affiliations: [], decisionMakers: [], authorizedSigners: [] };
      localStorage.setItem(key, JSON.stringify({ value: { schemaVersion: 3, companies: [company] }, savedAt: now }));
    }
  }, { kind, key, name });
  const pattern = new RegExp("async function " + adapter + "\\([^)]*\\)\\s*\\{");
  await page.route(/^http:\/\/127\.0\.0\.1:1428\/src\/lib\/storage\.ts(?:\?.*)?$/, async route => {
    const response = await route.fetch();
    const original = await response.text();
    const body = original.replace(pattern, head => head + "throw new Error(" + JSON.stringify(writeError) + ");");
    if (body === original) return route.abort("failed");
    await route.fulfill({ response, body });
  });
}

export async function testRegistry({ page, result, shot, kind, drag, visible }) {
  const entry = entries[kind];
  const button = page.locator(entry.table + " tbody .sticky-cell button.link-button").first();
  const label = button.locator("strong");
  const card = page.getByRole("dialog", { name: entry.dialog, exact: true });
  const read = () => page.evaluate(key => localStorage.getItem(key), entry.key);
  await label.waitFor();
  const before = await read();
  assert.ok(before);
  assert.equal(await label.innerText(), entry.name);
  const target = await button.evaluate(el => window.qaTarget(el));
  await label.evaluate(el => el.scrollIntoView({ block: "center", inline: "nearest" }));
  const selected = await drag(label);
  result.cardOpenedOnDrag = await card.isVisible();
  result.selectedExactly = selected === entry.name;
  await shot("selection");
  assert.equal(result.cardOpenedOnDrag, false, "Dragging the name opened a card");
  assert.equal(result.selectedExactly, true, "Selection did not preserve the full name");
  await button.press(entry.command);
  await card.waitFor();
  assert.equal(await card.locator("header h2").first().innerText(), entry.name);
  result.activatedBy = entry.command;

  const input = kind === "procurement" ? card.locator(".bid-identity textarea") : card.getByLabel(entry.field, { exact: true });
  const save = card.getByRole("button", { name: entry.save, exact: true });
  const body = card.locator(".drawer-body");
  const saveTarget = await save.evaluate(el => window.qaTarget(el));
  const inputTarget = await input.evaluate(el => window.qaTarget(el));
  await input.fill(entry.value);
  const box = await body.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, 10000);
  await page.waitForFunction(() => {
    const el = document.querySelector(".detail-drawer .drawer-body");
    return el.scrollTop > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
  });
  result.scrollBeforeSave = await body.evaluate(el => el.scrollTop);
  await save.press("Enter");
  const alert = body.locator(":scope > [role=alert]").first();
  await alert.waitFor();
  assert.ok((await alert.innerText()).includes(writeError), "Expected refusal at the simulated storage boundary");
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  result.errorVisibleImmediately = await visible(alert);
  result.errorFocused = await alert.evaluate(el => document.activeElement === el);
  result.scrollAfterSave = await body.evaluate(el => el.scrollTop);
  await shot("after-save");
  assert.ok(result.errorVisibleImmediately && result.errorFocused, "Write error is hidden or unfocused");
  assert.equal(await input.inputValue(), entry.value);
  assert.equal(await read(), before);
  result.draftRetained = true;
  return [[target, "Выделить имя в ячейке и открыть нужную карточку клавишей " + entry.command],
    [inputTarget, "Сверить точное значение поля после ошибки сохранения и прокрутки"],
    [saveTarget, "Проверить отказ тестового хранилища и сохранность ввода в форме"]];
}
