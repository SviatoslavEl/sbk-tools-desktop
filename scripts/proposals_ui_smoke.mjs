/** Synthetic application checks. All writes stay in a disposable browser context. */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { collectInteractions, emitQa } from "./interaction_probe.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
const browser = await chromium.launch({executablePath: process.env.CHROME_BIN});
const results = [], errors = [];
const origin = "http://127.0.0.1:1428", key = "sbk-tools:records:commercial-proposals";
const button = (where, name) => where.getByRole("button", {name, exact:true});
const title = n => "Учебная услуга № " + n;
const num = n => "УЧ-" + (100 + n);
const changed = "Изменённый предмет «Проверка» № 5";
async function exercise(editor, viewport) {
  const page = await browser.newPage({ viewport, locale:"ru-RU", timezoneId:"Europe/Moscow", serviceWorkers:"block" });
  await collectInteractions(page);
  page.setDefaultTimeout(7500);
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (editor || url.pathname !== "/src/lib/storage.ts") return route.continue();
    const response = await route.fetch();
    return route.fulfill({ response, body:(await response.text()).replace("editor: true,", "editor: false,") });
  });
  const tool = page.locator(".proposals-tool:visible"), records = tool.locator(".proposal-record");
  const input = page.locator("#proposal-title");
  const query = tool.locator(".proposal-search input");
  const rows = () => page.evaluate(k => JSON.parse(localStorage.getItem(k)),key);
  const check = async (control, action, verification, kind = "click") => {
    const desc = await control.evaluate(e => window.qaTarget(e));
    await action(control);
    await verification();
    results.push([...desc,kind,viewport.width,viewport.height]);
  };
  const click = (ctl, verify) => check(ctl,e => e.click(),verify);
  const fill = (ctl, text, verify) => check(ctl,e => e.fill(text),verify,"input");
  const count = async n => {
    await page.waitForFunction(n => document.querySelectorAll(".proposals-tool .proposal-record").length === n,n);
    assert.equal(await records.count(),n);
  };
  const enter = async () => {
    await page.locator(".dashboard-module").waitFor();
    assert.equal(await page.locator(".workspace-access-chip strong").innerText(), editor ? "Режим редактора" : "Режим просмотра");
    await button(page.locator(".sidebar nav"),"Коммерческие предложения").click();
    await count(9);
  };
  const open = async (n, expected = title(n)) => {
    await click(button(tool, "Открыть КП " + num(n) + " · редакция 1"), async () => {
      await input.waitFor();
      assert.equal(await input.inputValue(), expected);
      assert.equal(await input.isDisabled(), !editor);
    });
  };
  const close = async n => click(button(tool,"К списку"), () => count(n));
  const step = async index => {
    const ctl = tool.locator(".proposal-steps button").nth(index);
    await click(ctl,async () => assert.equal(await ctl.getAttribute("aria-current"), "step"));
  };
  const field = name => tool.getByLabel(name,{exact:true});
  const expectText = async (control, value) => assert.equal(await control.inputValue(),value);
  const write = (control, value) => fill(control,value,() => expectText(control,value));
  const toggle = async (details, child, expanded) => {
    await click(details.locator("summary"),async () => {
      assert.equal(await details.evaluate(e => e.open),expanded);
      assert.equal(await child.isVisible(),expanded);
    });
  };
  const next = index => click(button(tool,"Далее"),async () => {
    assert.equal(await tool.locator(".proposal-steps button").nth(index).getAttribute("aria-current"),"step");
  });

  async function checkWorkingLibrary() {
    // Desktop-only storage is unavailable in this browser. Check the honest
    // failure state and return path rather than treating it as a loaded list.
    const action = tool.locator(".working-library-open");
    const panel = tool.locator(".working-library-content");
    const initial = await rows();
    await click(action,async () => {
      await panel.getByRole("alert").waitFor();
      assert.equal(await action.getAttribute("aria-expanded"),"true");
      assert.match(await panel.getByRole("alert").innerText(),/Откройте СБК на компьютере/);
      assert.equal(await panel.locator(".working-proposal-list").count(),0);
    });
    await click(action,async () => {
      await panel.waitFor({state:"hidden"});
      assert.equal(await action.getAttribute("aria-expanded"),"false");
      assert.deepEqual(await rows(),initial);
    });
  }

  async function checkNewProposal() {
    const initial = await rows();
    const number = tool.locator("#proposal-number");
    const subject = "Учебное КП «Сервис»";
    await click(button(tool,editor ? "Новое КП" : "Новое локальное КП"),async () => {
      await input.waitFor();
      assert.equal(await input.isEditable(),true);
      await expectText(input,"");
      assert.equal(await button(tool,"Сохранить КП").count(),editor ? 1 : 0);
      if (!editor) assert.match(await tool.locator(".proposal-document-id").innerText(),/Локальная копия/);
      assert.deepEqual(await rows(),initial);
    });
    await write(number,num(10));
    await write(input,subject);
    if (!editor) {
      await click(button(tool,"К списку"),() => button(page,"Заменить без сохранения").waitFor());
      await click(button(page,"Заменить без сохранения"),async () => {
        await count(3);
        assert.deepEqual(await rows(),initial);
        assert.equal(await page.evaluate(() => localStorage.getItem("sbk-tools:draft:commercial-proposals:proposal:new")),null);
      });
      return;
    }

    const issuer = "Учебный исполнитель", recipient = "Учебный заказчик";
    const inn = "1234567890", person = "Иван Петров";
    const service = "Поддержка, 1 месяц", detail = "Тестовый пример";
    const delivery = "3 месяца", payment = "Ежемесячно", signer = "Тестовый подписант";
    const issuerDetails = tool.locator(".proposal-document-party-details").first();
    const addressee = tool.locator(".proposal-more-fields").first();
    const innField = field("Исполнитель: ИНН"), personField = field("Адресат: ФИО");
    await write(field("Исполнитель: Полное наименование"),issuer);
    await write(field("Заказчик: Полное наименование"),recipient);
    await toggle(issuerDetails,innField,true);
    await fill(innField,inn,async () => {
      await expectText(innField,inn);
      assert.equal(await issuerDetails.locator("summary span").innerText(),"ИНН "+inn);
    });
    await toggle(issuerDetails,innField,false);
    await toggle(addressee,personField,true);
    await fill(personField,person,async () => {
      await expectText(personField,person);
      assert.equal(await addressee.locator("summary span").innerText(),person);
    });
    await toggle(addressee,personField,false);
    await next(1);

    const cards = tool.locator(".proposal-line-card");
    const lineTitle = field("Позиция 1: Наименование"), price = field("Позиция 1: Цена за единицу, ₽");
    const quantity = field("Позиция 1: Количество"), description = field("Позиция 1: Описание");
    const tax = field("Позиция 1: НДС"), basis = field("Позиция 1: Ввод цены");
    const amount = async value => {
      const shown = await cards.first().locator(".proposal-line-sum").innerText();
      assert.equal(shown.replace(/\s/gu,""),value+",00₽");
    };
    await write(lineTitle,service);
    await fill(price,"100000",async () => {
      assert.equal((await price.inputValue()).replace(/\s/gu,""),"100000");
      await amount("100000");
    });
    await fill(quantity,"3",async () => {await expectText(quantity,"3");await amount("300000");});
    await check(tax,e => e.selectOption("22"),async () => {
      await expectText(tax,"22"); await amount("300000");
    },"change");
    await check(basis,e => e.selectOption("net"),async () => {
      await expectText(basis,"net"); await amount("366000");
      assert.match((await tool.locator(".proposal-footer").innerText()).replace(/\s/gu,""),/НДС:66000,00₽/);
    },"change");
    const descriptionBox = tool.locator(".proposal-line-description");
    await toggle(descriptionBox,description,true);
    await fill(description,detail,async () => {
      await expectText(description,detail);
      assert.equal(await descriptionBox.locator("summary span").innerText(),detail);
    });
    await toggle(descriptionBox,description,false);
    const originalId = await lineTitle.getAttribute("id");
    await click(button(tool,"Добавить позицию"),async () => {
      assert.equal(await cards.count(),2);
      await expectText(field("Позиция 2: Наименование"),"");
      await expectText(field("Позиция 2: Количество"),"1");
      assert.notEqual(await field("Позиция 2: Наименование").getAttribute("id"),originalId);
      await expectText(lineTitle,service);
    });
    await click(button(tool,"Удалить: Позиция 2"),async () => {
      assert.equal(await cards.count(),1);
      assert.equal(await lineTitle.getAttribute("id"),originalId);
      await expectText(lineTitle,service); await amount("366000");
    });
    await next(2);
    await write(tool.locator("#proposal-deliveryTerms"),delivery);
    await write(tool.locator("#proposal-paymentTerms"),payment);
    await write(field("Подписант КП: ФИО"),signer);
    await next(3); await next(4);
    const issues = tool.locator(".proposal-issues button");
    const authority = tool.locator('[id="proposal-signer.basis"]');
    await click(issues.filter({hasText:"Основание полномочий не указано"}), async () => {
      await authority.waitFor();
      await page.waitForFunction(() => document.activeElement?.id === "proposal-signer.basis");
      assert.equal(await tool.locator(".proposal-steps button").nth(2).getAttribute("aria-current"),"step");
      assert.equal(await authority.evaluate(e => e.closest("details").open),true);
    });
    await fill(authority,"Устав",async () => {
      await expectText(authority,"Устав");
      await step(4);
      assert.equal(await issues.count(),0);
      await tool.getByText("Обязательные данные заполнены.",{exact:true}).waitFor();
    });

    await click(button(tool,"Сохранить КП"),async () => {
      await page.waitForFunction(([k,n]) => JSON.parse(localStorage.getItem(k)).some(r => r.payload.number === n),[key,num(10)]);
      const saved = await rows();
      assert.equal(saved.length,initial.length+1);
      const added = saved.find(r => r.payload.number === num(10));
      assert.deepEqual(saved.filter(r => r.id !== added.id),initial);
      const p = added.payload;
      assert.deepEqual([p.title,p.issuer.name,p.issuer.inn,p.recipient.name,p.addressee.fullName],[subject,issuer,inn,recipient,person]);
      assert.deepEqual([p.deliveryTerms,p.paymentTerms,p.signer.fullName,p.signer.basis],[delivery,payment,signer,"Устав"]);
      assert.equal(p.lines.length,1);
      const line = p.lines[0];
      assert.deepEqual([line.title,line.description,line.unitPrice,line.quantity,line.tax.rate,line.priceBasis],[service,detail,"100000","3",22,"net"]);
      assert.equal(originalId,"proposal-lines.title-"+line.id);
      await tool.getByText("Все изменения сохранены в общей базе",{exact:true}).waitFor();
    });
    await close(10); await open(10,subject);
    await expectText(number,num(10)); await expectText(innField,inn); await expectText(personField,person);
    await step(1); await expectText(description,detail); await amount("366000");
    await step(2); await expectText(authority,"Устав"); await close(10);
  }
  try {
    await page.goto(origin);
    await page.locator(".dashboard-module").waitFor();
    const before = await page.evaluate(async k => {
      const { createProposal } = await import("/src/modules/proposals/defaults.ts");
      const data = Array.from({length:9}, (_,i) => {
        const n = i+1, payload = createProposal(), time = "2030-01-01T10:00:00Z";
        payload.number = "УЧ-" + (100 + n);
        payload.title = "Учебная услуга № " + n;
        payload.issuer.name = "Учебный исполнитель";
        payload.recipient.name = [2,5,8].includes(n) ? "Подборка" : "Заказчик " + n;
        Object.assign(payload.lines[0], {title:"Услуга",quantity:"2.5",unitPrice:"100.01",priceBasis:"net",discountPercent:"10",tax:{kind:"vat",rate:22}});
        return {id:"test-proposal-"+n,title:payload.title,payload,archived:false,createdAt:time,updatedAt:time};
      });
      localStorage.setItem(k,JSON.stringify(data));
      return data;
    },key);
    await page.reload(); await enter();
    await fill(query,"несуществующий запрос", () => tool.getByText("КП по этому запросу не найдены").waitFor());
    await click(button(tool,"Сбросить поиск"),async () => {await count(9); assert.equal(await query.inputValue(),"");});
    for (const n of [1,5,9]) { await open(n); await close(9); }
    await fill(query,"  ПОДБОРКА  ", () => count(3));
    for (const n of [2,5,8]) { await open(n); await close(3); }
    await open(5);
    const menu = tool.locator(".proposal-other-actions");
    await click(menu.locator("summary"),() => button(menu,editor ? "Создать копию" : "Локальная копия").waitFor());
    await page.keyboard.press("Escape");
    assert.equal(await menu.evaluate(e => e.open),false);
    await step(1);
    assert.match(await tool.locator(".proposal-footer").innerText(), /274,52/);
    await step(2); await step(3); await step(4); await step(0);
    if (editor) {
      await fill(input,changed,async () => assert.equal(await input.inputValue(), changed));
      const dialog = page.getByRole("dialog",{name:"Есть несохранённые изменения КП"});
      await click(button(tool,"К списку"),() => dialog.waitFor());
      await click(button(dialog,"Отмена"),async () => {await dialog.waitFor({state:"hidden"});assert.equal(await input.inputValue(), changed);});
      const save = button(tool,"Сохранить КП");
      await check(save,e => e.dblclick(), async () => {
        await page.waitForFunction(([k,text]) => JSON.parse(localStorage.getItem(k))[4].payload.title === text,[key,changed]);
        const saved = await rows();
        assert.equal(saved.length,9);
        assert.equal(saved[4].id,before[4].id);
        assert.deepEqual(saved.filter((_,i)=>i!==4),before.filter((_,i)=>i!==4));
      },"dblclick");
      // The application restores the last active tool, not the dashboard.
      await page.reload();
      await tool.waitFor();
      assert.equal(await page.locator(".page-symbol").getAttribute("data-tool"),"proposals");
      assert.equal(await page.locator(".workspace-access-chip strong").innerText(),"Режим редактора");
      await count(9); await open(5,changed); await close(9);
    } else {
      assert.equal(await button(tool,"Сохранить КП").isEnabled(),false);
      await close(3);
      assert.equal(await tool.locator(".proposal-archive-action").count(),0);
      assert.deepEqual(await rows(),before);
    }
    const catalog = page.locator(".proposal-template-catalog");
    await click(button(tool,"Шаблоны КП"), () => catalog.waitFor());
    assert.equal(await catalog.locator(".proposal-template-starter-list article").count(),2);
    const templateSearch = catalog.getByLabel("Поиск шаблонов");
    await fill(templateSearch,"Без результатов",() => button(catalog,"Сбросить поиск").waitFor());
    await click(button(catalog,"Сбросить поиск"),async () => {
      assert.equal(await templateSearch.inputValue(),"");
      assert.equal(await catalog.locator(".proposal-template-starter-list article").count(),2);
    });
    await page.keyboard.press("Escape"); await catalog.waitFor({state:"hidden"});
    assert.equal(await tool.locator(".proposal-quickbrand").count(),2);
    for(const i of [0,1]) {
      await click(tool.locator(".proposal-quickbrand").nth(i),() => tool.locator(".proposal-document-form").waitFor());
      await click(button(tool,"Проверить и выгрузить"),() => tool.locator(".proposal-issues.is-error").waitFor());
      await click(button(tool,"К списку"),() => button(page,"Заменить без сохранения").waitFor());
      await click(button(page,"Заменить без сохранения"),() => count(editor ? 9 : 3));
    }
    await checkWorkingLibrary();
    await checkNewProposal();
    if (!editor) assert.deepEqual(await rows(),before);
    console.log("Proposals UI passed", editor, viewport.width, viewport.height);
  } finally { await page.close(); }
}
try {
  for (const editor of [false,true]) for (const viewport of [{width:1366,height:768},{width:1024,height:640},{width:1920,height:1080}]) await exercise(editor,viewport);
  assert.deepEqual(errors,[]);
} finally {
  emitQa("QA_VERIFIED",results);
  await browser.close();
}
