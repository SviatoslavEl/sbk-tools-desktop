// SUITE=visual_more or visual_extra. The two local Vite servers share one synthetic dataset.
// Each shot gets an empty browser context. No Tauri profile, disk backup, AI call or document.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const { chromium } = createRequire(import.meta.url)("playwright");
const dir = process.env.SBK_UI_REPORTS;
mkdirSync(dir, {recursive:true});
const now = "2026-12-25T10:00:00Z";
const sizes = [[1280,720], [1920,1080]];
const sources = [["base","http://127.0.0.1:1429"], ["current","http://127.0.0.1:1428"]];
const tables = {
  staff: ".registry-staff-table",
  contracts: ".registry-contracts-table",
  companies: ".registry-counterparties-table",
  procurement: ".procurement-overview-table",
};
const groups = {
  visual_more: [...Object.keys(tables), "backup", "status"],
  visual_extra: ["proposals", "scanner", "intelligence", "archive"],
};
const screens = groups[process.env.SUITE || "visual_more"];
assert.ok(screens, "Choose visual_more or visual_extra");
const tools = { companies:"counterparties", backup:"settings" };
const fixture = JSON.parse(readFileSync(process.env.SBK_PAYMENT_FIXTURE,"utf8"));
assert.equal(fixture.records[0].id, "11111111-1111-4111-8111-111111111111", "Use scripts/payment_demo.ts");
const copies = [
  {fileName:"СБК-2026-12-24.sbkbackup", modifiedAt:"2026-12-24T16:30:00Z", sizeBytes:132688*1024, pinned:false},
  {fileName:"СБК-2026-12-18.sbkbackup", modifiedAt:"2026-12-18T16:30:00Z", sizeBytes:125440*1024, pinned:true},
].map(item => ({...item, path:"qa/" + item.fileName}));
const browser = await chromium.launch({executablePath:process.env.CHROME_BIN,headless:true,args:["--lang=ru-RU"]});
const results = [], failures = [];

// Use the actual model constructors once, then serialize once for both builds and both sizes.
async function makeSeed() {
  const page = await browser.newPage({locale:"ru-RU",timezoneId:"Europe/Moscow",serviceWorkers:"block"});
  const origin = sources[1][1];
  try {
    await page.route("**/*",route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === "/") return route.fulfill({contentType:"text/html",body:"<!doctype html><title>QA</title>"});
      return route.continue();
    });
    await page.clock.setFixedTime(new Date(now));
    await page.goto(origin);
    return await page.evaluate(async ({fixture,now}) => {
      const {emptyStaff,emptyStaffDocument,emptyOrganizationalAssignment} = await import("/src/modules/staff/types.ts");
      const {emptyProcurement} = await import("/src/modules/procurement/types.ts");
      const {emptyCompany} = await import("/src/modules/contracts/companies.ts");
      const {createProposal} = await import("/src/modules/proposals/defaults.ts");
      const {records:[first],ledger,companies} = fixture;
      const names = ["Ирина Смирнова","Андрей Сазонов","Вера Сергеева","Мария Лескова","Иван Макаров","Алексей Орлов",
        "Елена Волкова","Дмитрий Новиков","София Морозова","Сергей Белов","Ольга Громова","Тимур Егоров"];
      const jobs = ["Проектировщик","Инженер","Аналитик","Руководитель проекта"];
      const subjects = ["Обследование здания","Проектирование сети","Расчёт нагрузок","Модернизация склада",
        "Аудит документации","Схема электроснабжения","Съёмка участка","Инженерные изыскания",
        "Технический надзор","Экспертиза проекта","Обследование конструкций","Оценка рисков"];
      const dates = ["2026-12-24","2026-12-25","2026-12-28","2026-12-30","2027-01-15","2027-02-02"];
      const record = (id,title,payload,archived=false) => ({id,title,payload,archived,createdAt:"2026-11-30T09:00:00Z",updatedAt:now});
      const clients = names.map((fullName,i) => {
        const co = i ? emptyCompany(now,"demo-client-"+i) : companies.companies.find(c=>c.scope==="external");
        if (i) co.name = "АО «Пример "+String(i).padStart(2,"0")+"»";
        const digits=String(i+1).padStart(9,"0");
        co.inn = digits+([2,4,10,3,5,9,4,6,8].reduce((sum,factor,j)=>sum+factor*Number(digits[j]),0)%11%10);
        co.kpp = "77100"+String(1000+i);
        co.decisionMakers = [{id:"p-"+i,fullName,position:jobs[i%4],isPrimary:true,department:"Проектный отдел",
          email:"contact"+i+"@example.test",phone:"",notes:""}];
        if (i) companies.companies.push(co);
        return co;
      });
      const staff = names.map((fullName,i) => {
        const job = {...emptyOrganizationalAssignment(),id:"job-"+i,legalEntity:first.payload.performingLegalEntity,
          department:i%2?"Проектирование":"Изыскания",position:jobs[i%4],status:"Работает",startDate:"2022-05-01"};
        const doc = {...emptyStaffDocument(),id:"doc-"+i,name:i%2?"Проектирование":"Охрана труда",issuer:"Учебный центр",
          seriesNumber:"УЦ-"+(200+i),issuedDate:"2025-01-01",expiresDate:dates[i%dates.length]};
        return record("staff-"+i,fullName,{...emptyStaff(),fullName,organizationalAssignments:[job],grade:"Специалист",
          primarySpecialization:subjects[i],experienceYears:3+i,documents:[doc],disclosureAllowed:i%3!==0},i===11);
      });
      const contracts = clients.map(({id:customerCompanyId,name:customer},i) => {
        if (!i) return first;
        const number = "ПР-"+(100+i);
        const payload = {...first.payload,number,customer,customerCompanyId,subject:subjects[i],responsible:names[i],
          amount:350000+72000*i,paidAmount:0,payments:undefined,currency:"RUB",paymentStatus:"Ожидается",
          paymentActualDate:"",paymentPlannedDate:"2027-01-21",actsStatus:"Не подготовлены"};
        return record("contract-"+i,number+" · "+customer,payload);
      });
      const bids = subjects.map((name,i) => {
        const data = {...emptyProcurement(),name,customer:clients[i].name,subject:name,platform:"Учебная площадка",
          status:["Подготовка","Подготовка","Черновик","Подана"][i%4],submissionDeadline:dates[i%dates.length],
          submissionTime:"12:00",timeZone:"МСК",nmc:i===2?0:100000*(i+3),nmcNotRequired:i===2,responsible:names[i]};
        data.goNoGoCriteria.forEach((v,j)=>v.id="criterion-"+i+"-"+j);
        return record("bid-"+i,name,data,i>=10);
      });
      const offers = subjects.slice(0,9).map((title,i) => {
        const data = createProposal(new Date(now));
        Object.assign(data,{number:"КП-"+(101+i),title,familyId:"offer-"+i});
        data.issuer.name = first.payload.performingLegalEntity;
        data.recipient.name = clients[i].name;
        Object.assign(data.lines[0],{id:"line-"+i,title,unitPrice:String(75000+i*15000),quantity:"2",tax:{kind:"vat",rate:22}});
        return record("proposal-"+i,title,data,i===8);
      });
      const draft = value => ({value,savedAt:now});
      const seed = {
        "sbk-tools:records:staff":staff,
        "sbk-tools:records:procurement":bids,
        "sbk-tools:records:contract-experience":contracts,
        "sbk-tools:records:commercial-proposals":offers,
        "sbk-tools:draft:contract-experience:company-directory-v1":draft(companies),
        "sbk-tools:draft:contract-experience:payments-ledger-v1":draft(ledger),
      };
      return Object.fromEntries(Object.entries(seed).map(([key,value])=>[key,JSON.stringify(value)]));
    },{fixture,now});
  } finally { await page.context().close(); }
}

async function prepare(page,screen,phase) {
  const tool = tools[screen] ?? screen;
  await page.locator('.page-symbol[data-tool="'+tool+'"]').waitFor({state:"attached"});
  assert.equal(await page.locator(".workspace-access-chip strong").innerText(),"Режим редактора");
  if (tables[screen]) {
    const rows = page.locator(tables[screen]+" > tbody > tr:not(.department-group-row)");
    await rows.nth(4).waitFor();
    assert.equal(await rows.count(),{staff:11,contracts:12,companies:12,procurement:10}[screen]);
    return;
  }
  if (screen==="backup") {
    const button = name => page.getByRole("button",{name,exact:true});
    await button("Резервные копии").click();
    const list = page.locator(".backup-list > div");
    await list.nth(1).waitFor();
    assert.equal(await list.count(),2);
    const create = button("Создать резервную копию");
    await create.click();
    await page.waitForFunction(()=>window.qaCreating===true);
    assert.ok(await create.isDisabled());
    await page.getByText("Создаём резервную копию…",{exact:true}).first().waitFor();
    if (phase==="current") {
      await page.locator(".backup-activity[data-operation=create] [role=timer]").filter({hasText:/\d+:[0-5][1-9]/}).waitFor();
    } else await page.waitForTimeout(1100);
    // Keep both archive rows and the in-progress operation in the compact viewport.
    await list.last().evaluate(node=>node.scrollIntoView({block:"nearest",inline:"nearest"}));
  } else if (screen==="status") {
    await page.locator(".status-toolbar").filter({hasText:"Проверено:"}).waitFor();
  } else if (screen==="proposals") {
    await page.locator(".proposals-tool .proposal-record").nth(4).waitFor();
  } else if (screen==="scanner") {
    await page.locator(".scanner-document-empty").waitFor();
  } else if (screen==="intelligence") {
    const input=page.locator('.iw-chat textarea[aria-label="Сообщение для ИИ"]');
    const text="Какие сроки подачи указаны в документации?";
    await input.fill(text); // Unsaved local draft only, no Enter or Send.
    assert.equal(await input.inputValue(),text);
  } else if (screen==="archive") {
    const rows = page.locator(".archive-row");
    await rows.nth(3).waitFor();
    await rows.first().locator("input").check();
    assert.equal(await page.locator(".archive-row input:checked").count(),1);
  }
}

async function measure(page,screen) {
  return page.evaluate(({tableSelector,screen})=>{
    const table = tableSelector && document.querySelector(tableSelector);
    const content = document.querySelector(".tool-content");
    const result = {
      pageOverflow:document.documentElement.scrollWidth-innerWidth,
      toolOverflow:content?content.scrollWidth-content.clientWidth:null,
      locale:navigator.language,documentLanguage:document.documentElement.lang,
      dateLocale:Intl.DateTimeFormat().resolvedOptions().locale,
    };
    const inside = el => {
      const r=el.getBoundingClientRect();
      return r.width>0 && r.height>0 && r.left>=0 && r.right<=innerWidth && r.top>=0 && r.bottom<=innerHeight &&
        [.1,.5,.9].every(f=>el.contains(document.elementFromPoint(r.left+r.width/2,r.top+f*r.height)));
    };
    if (table) {
      const rows = [...table.querySelectorAll(":scope > tbody > tr:not(.department-group-row)")];
      const heads = [...table.querySelectorAll(":scope > thead > tr > th")];
      let top=Math.max(0,...heads.map(th=>th.getBoundingClientRect().bottom)),bottom=innerHeight;
      for(let node=table;node;node=node.parentElement) {
        if(getComputedStyle(node).overflowY==="visible") continue;
        const y=node.getBoundingClientRect().top+node.clientTop;
        top=Math.max(top,y);
        bottom=Math.min(bottom,y+node.clientHeight);
      }
      result.rows = rows.filter(el => {
        const rect=el.getBoundingClientRect();
        return rect.height>0 && rect.top>=top && rect.bottom<=bottom;
      }).length;
      result.totalRows=rows.length;
      result.tableOverflow=table.parentElement.scrollWidth-table.parentElement.clientWidth;
    } else if (screen==="backup") {
      const activity = document.querySelector(".backup-activity") || document.querySelector(".settings-module > .notice");
      const timer = document.querySelector(".backup-activity [role=timer]");
      result.activityVisible=!!activity && inside(activity);
      result.timerVisible=!!timer && inside(timer);
      result.rows=[...document.querySelectorAll(".backup-list > div")].filter(inside).length;
    } else if (screen==="archive" || screen==="proposals") {
      // Include per-card archive actions even when the main button fits but its footer does not.
      const rows=[...document.querySelectorAll(screen==="archive"?".archive-row":".proposal-record-card")];
      result.rows=rows.filter(inside).length;
      result.totalRows=rows.length;
    }
    return result;
  },{screen,tableSelector:tables[screen]});
}

// Exercise controls only after both JPEGs are captured, so keyboard focus, sort order
// and the window size are identical at capture time in both builds.
async function checkCompanies(page,width) {
  const table = page.locator(tables.companies);
  const byName = table.locator("th[aria-sort]").first();
  const names = () => table.locator("tbody .sticky-cell strong").allTextContents();
  const initial = await names();
  for (const [w,h] of width===1280 ? [[1280,720],[1000,610],[800,400]] : [[1920,1080]]) {
    await page.setViewportSize({width:w,height:h});
    await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    const first = byName.locator("button");
    await first.click();
    assert.equal(await byName.getAttribute("aria-sort"),"descending");
    assert.deepEqual(await names(),initial.slice().reverse());
    await first.press("Enter");
    assert.equal(await byName.getAttribute("aria-sort"),"ascending");
    assert.deepEqual(await names(),initial);
    const state = await table.evaluate(async table => {
      const scroller = table.parentElement;
      const pos = () => {
        const headers = table.tHead.rows[0].cells;
        const actions = headers[headers.length-1].getBoundingClientRect();
        const arrow = headers[headers.length-2].querySelector(".sortable-header span:last-child").getBoundingClientRect();
        return {name:headers[1].getBoundingClientRect().left,actions:actions.left,arrow:arrow.right};
      };
      scroller.scrollLeft=0;
      const start = pos();
      scroller.scrollLeft=scroller.scrollWidth;
      await new Promise(r=>requestAnimationFrame(r));
      const end = pos();
      const moved = scroller.scrollLeft;
      scroller.scrollLeft=0;
      return {start,end,moved,pinned:table.dataset.pinIdentifier==="true",actions:table.dataset.pinActions==="true",
        overflow:document.querySelector(".tool-content").scrollWidth-document.querySelector(".tool-content").clientWidth};
    });
    console.log("QA_COMPANY_COLUMNS",w,h,JSON.stringify(state));
    assert.equal(state.overflow,0);
    assert.ok(state.end.arrow<=state.end.actions,"Last sort arrow under the action column");
    assert.equal(state.actions,true);
    assert.ok(Math.abs(state.start.actions-state.end.actions)<1);
    if (state.pinned) assert.ok(Math.abs(state.start.name-state.end.name)<1);
    if (w>=1280) {
      assert.equal(state.moved,0);
      assert.ok(state.pinned);
    } else assert.ok(state.moved>0);
  }
}

async function checkMoneyHeader(page,screen,width) {
  const table = page.locator(tables[screen]);
  const header = table.locator("th.registry-money-header");
  const label = screen==="contracts" ? "Сумма" : "НМЦ";
  const grip = header.getByRole("separator",{name:"Ширина столбца «"+label+"»",exact:true});
  const measure = async () => {
    const state = await header.evaluate(th => {
      const cell = th.closest("table").tBodies[0].rows[0].cells[th.cellIndex];
      const money = cell.querySelector(".registry-money").getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(th.querySelector(".sortable-header span") || th.firstChild);
      const text = range.getBoundingClientRect();
      const arrow = th.querySelector(".sortable-header [aria-hidden]")?.getBoundingClientRect();
      const grip = th.querySelector(".registry-column-grip").getBoundingClientRect();
      // The header reserves additional space for the resize handle.
      const inset = parseFloat(getComputedStyle(th).paddingRight) - parseFloat(getComputedStyle(cell).paddingRight);
      return {label:range.toString(),gap:money.right-text.right,inset,
        fits:text.width>0 && text.right<=grip.left && (!arrow || arrow.right<=text.left)};
    });
    console.log("QA_MONEY_HEADER",screen,width,JSON.stringify(state));
    assert.equal(state.label,label);
    assert.ok(state.fits && Math.abs(state.gap-state.inset)<1,"Money heading is misaligned or overlaps its controls");
  };
  await measure();
  const button = header.locator("button");
  if (screen==="contracts") {
    const amounts = () => table.locator("tbody td > .registry-money").evaluateAll(nodes =>
      nodes.map(el=>Number(el.textContent.replace(/[^0-9]/g,""))));
    const ascending = (await amounts()).sort((a,b)=>a-b);
    await button.click();
    assert.equal(await header.getAttribute("aria-sort"),"ascending");
    assert.deepEqual(await amounts(),ascending);
    await measure();
    await button.press("Enter");
    assert.equal(await header.getAttribute("aria-sort"),"descending");
    assert.deepEqual(await amounts(),ascending.reverse());
    await measure();
  } else assert.equal(await button.count(),0);
  const initial = Number(await grip.getAttribute("aria-valuenow"));
  await grip.press("ArrowLeft");
  assert.equal(Number(await grip.getAttribute("aria-valuenow")),initial-8);
  await measure();
  await grip.press("Enter");
  assert.equal(Number(await grip.getAttribute("aria-valuenow")),initial);
}

async function checkDetails(page,screen,width,metrics) {
  if (screen==="contracts" || screen==="procurement") await checkMoneyHeader(page,screen,width);
  if (screen==="backup") {
    assert.ok(metrics.activityVisible && metrics.timerVisible,"Backup progress is obscured");
    assert.equal(metrics.rows,2);
    assert.equal(await page.locator(".backup-surface .surface-title > span").innerText(),"2 копии");
  } else if (screen==="companies") {
    await checkCompanies(page,width);
  } else if (screen==="staff") {
    const field = page.getByLabel("Назначения на дату");
    const state = await field.evaluate(input => {
      const rect = input.getBoundingClientRect();
      const text = input.nextElementSibling;
      const r = text.getBoundingClientRect();
      return {value:input.value,date:text.textContent,height:rect.height,
        fits:r.width>0 && r.left>=rect.left && r.right<=rect.right-24 && r.top>=rect.top && r.bottom<=rect.bottom,
        native:typeof input.showPicker==="function" && getComputedStyle(text).pointerEvents==="none"};
    });
    console.log("QA_STAFF_DATE",width,JSON.stringify(state));
    assert.deepEqual(state,{value:"2026-12-25",date:"25.12.2026",height:33,fits:true,native:true});
    await field.focus();
    assert.ok(await field.evaluate(el=>el.matches(":focus") && el.nextElementSibling.getClientRects().length===0));
    await field.press("ArrowDown");
    assert.notEqual(await field.inputValue(),state.value);
    await field.press("ArrowUp");
    assert.equal(await field.inputValue(),state.value);
    await field.blur();
    await page.locator(".staff-list .date-filter [aria-hidden=true]").waitFor();
  } else if (screen==="procurement") {
    // At 13:00 Moscow time, rows 0 and 6 expired yesterday. Row 1 expired
    // at noon. Row 7 has the same deadline, but has already been submitted.
    const rows = page.locator(tables.procurement+" tbody tr");
    const expired = rows.locator(".bid-col-deadline .status.danger");
    assert.equal(await page.locator(".bid-stats > span").filter({hasText:"Просрочено"}).locator("strong").innerText(),"3");
    assert.equal(await expired.count(),3);
    for (const i of [0,6]) assert.equal(await rows.nth(i).locator(".bid-col-deadline .status.danger").innerText(),"24.12.2026 12:00 МСК");
    const due = rows.nth(1);
    assert.equal(await due.locator(".registry-identifier-text").innerText(),"Проектирование сети");
    assert.equal(await due.locator(".sticky-cell small").innerText(),"25.12.2026");
    assert.equal(await due.locator(".bid-row-status").innerText(),"Подготовка");
    assert.equal(await due.locator(".bid-col-deadline .status.danger").innerText(),"25.12.2026 12:00 МСК");
    assert.equal(await due.locator(".bid-col-deadline small").innerText(),"срок истёк");
    assert.equal(await rows.nth(7).locator(".bid-row-status").innerText(),"Подана");
    assert.equal(await rows.nth(7).locator(".bid-col-deadline .status.danger").count(),0);
    console.log("QA_OVERDUE",width,await expired.allTextContents());
  } else if (screen==="proposals") {
    assert.equal(metrics.rows,width===1280?6:8);
  } else if (screen==="archive") {
    assert.equal(metrics.rows,4);
  } else if (screen==="intelligence") {
    for (const name of ["Новый чат","Новый проект"]) {
      const icon = page.getByRole("button",{name,exact:true}).locator("svg[aria-hidden=true]");
      assert.ok(await icon.isVisible());
    }
  }
}

// Keep all QA_PREVIEW lines within the GitHub log budget, independent of page density.
// The artifact always contains the high-quality, original-size JPEG.
async function preview(page,name,width) {
  const budget = width===1280 ? 135000 : 205000;
  for (const quality of [76,68,58,48,38,28,18]) {
    const data=await page.screenshot({type:"jpeg",quality,animations:"disabled"});
    if (data.length>budget) continue;
    const encoded=data.toString("base64");
    for(let i=0;i<encoded.length;i+=6000) console.log("QA_PREVIEW "+name+" "+i+" "+encoded.slice(i,i+6000));
    return quality;
  }
  throw Error("Preview exceeds its size limit: "+name);
}

async function capture(seed,seedId,screen,phase,origin,width,height) {
  const name=[phase,screen,width].join("-");
  const page=await browser.newPage({viewport:{width,height},locale:"ru-RU",timezoneId:"Europe/Moscow",deviceScaleFactor:1,serviceWorkers:"block"});
  page.setDefaultTimeout(11000);
  const errors=[];
  page.on("pageerror",e=>errors.push(e.message));
  try {
    await page.clock.setFixedTime(new Date(now));
    await page.addInitScript(({origin,tool,seed,copies})=>{
      if (location.origin!==origin) return;
      localStorage.setItem("sbk-tools:last-tool",tool);
      for(const [key,value] of Object.entries(seed)) localStorage.setItem(key,value);
      window.qaCopies=copies;
    },{origin,tool:tools[screen]??screen,seed,copies});
    await page.route("**/*",async route=>{
      const url=new URL(route.request().url());
      if (url.origin!==origin) {
        errors.push("Blocked non-local request");
        return route.abort();
      }
      if (screen!=="backup" || url.pathname!=="/src/lib/storage.ts") return route.continue();
      const response=await route.fetch({maxRedirects:0});
      const body=(await response.text()).replace(/async function (listBackups|createBackup)\([^)]*\)\s*\{/g,
        (head,key)=>head+(key==="listBackups"?"return window.qaCopies;":"window.qaCreating=true; return new Promise(()=>{});"));
      await route.fulfill({response,body});
    });
    const start=Date.now();
    await page.goto(origin);
    await prepare(page,screen,phase);
    const loadMs=Date.now()-start;
    await page.mouse.move(1,1);
    await page.evaluate(async()=>{ await document.fonts.ready; await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))); });
    await page.waitForTimeout(240);
    const metrics=await measure(page,screen);
    await page.screenshot({path:join(dir,name+".jpg"),type:"jpeg",quality:90,animations:"disabled"});
    const result={name,screen,phase,width,height,loadMs,seedId,...metrics};
    results.push(result);
    console.log("QA_METRIC",JSON.stringify(result));
    result.previewQuality=await preview(page,name,width);
    assert.equal(metrics.pageOverflow,0);
    if (phase==="current") await checkDetails(page,screen,width,metrics);
    assert.ok(await page.evaluate(data=>Object.entries(data).every(([key,v])=>localStorage.getItem(key)===v),seed),"Source fixture changed");
    assert.deepEqual(errors,[]);
  } catch(error) {
    failures.push({name,error:error.message.slice(0,600),errors:errors.slice(0,3)});
    await page.screenshot({path:join(dir,name+"-failure.jpg"),type:"jpeg",quality:80,timeout:3000}).catch(()=>{});
  } finally {await page.context().close();}
}

try {
  const seed=await makeSeed();
  const seedId=createHash("sha256").update(JSON.stringify([seed,copies])).digest("hex").slice(0,16);
  for(const [phase,origin] of sources) {
    for(const [width,height] of sizes) {
      for(const screen of screens) await capture(seed,seedId,screen,phase,origin,width,height);
    }
  }
  writeFileSync(join(dir,"metrics.json"),JSON.stringify(results,null,2));
  if(failures.length) console.log("QA_SCREEN_FAILURES",JSON.stringify(failures));
  assert.deepEqual(failures,[]);
  assert.equal(results.length,screens.length*sizes.length*sources.length);
} finally { await browser.close(); }
