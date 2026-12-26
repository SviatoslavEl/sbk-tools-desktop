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
      const rows=[...document.querySelectorAll(screen==="archive"?".archive-row":".proposal-record")];
      result.rows=rows.filter(inside).length;
      result.totalRows=rows.length;
    }
    return result;
  },{screen,tableSelector:tables[screen]});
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
    assert.ok(await page.evaluate(data=>Object.entries(data).every(([key,v])=>localStorage.getItem(key)===v),seed),"Source fixture changed");
    assert.equal(metrics.pageOverflow,0);
    if (phase==="current" && screen==="backup") assert.ok(metrics.activityVisible && metrics.timerVisible,"Backup progress is obscured");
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
