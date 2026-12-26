// Screen geometry at logical window sizes only. This does not set Windows display DPI.
import { collectInteractions,emitQa } from "./interaction_probe.mjs";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const { chromium }=createRequire(import.meta.url)("playwright");
const browser=await chromium.launch({executablePath:process.env.CHROME_BIN});
const tools=["Главная","ИИ-помощник","Закупки","Калькулятор","Коммерческие предложения","Сканер документов","Контрагенты","Кадры","Реестр договоров","Контроль оплат","Центр состояния","Архив","Настройки","О программе"];
const physical=[[1280,720],[1366,768],[1536,864],[1920,1080],[2560,1440],[3840,2160]];
const matrix=physical.flatMap(([w,h])=>(w===3840?[100,125,150,200]:[100,125,150]).map(p=>[Math.floor(w*100/p),Math.floor(h*100/p),w,h,p]));
for (const [w,h] of [[800,400],[801,401],[853,400],[900,600],[960,1030],[940,1250],[1920,600],[1023,650],[1024,650],[1025,650],[1360,860]]) matrix.push([w,h,0,0,0]);
const controls=new Map(),res=[],errors=[];
try{
  for(const editor of [false,true]){
    const page=await browser.newPage({viewport:{width:1366,height:768},timezoneId:"Europe/Moscow",locale:"ru-RU"});
    await collectInteractions(page);
    page.setDefaultTimeout(15000);
    page.on("pageerror",e=>errors.push(String(e)));
    await page.clock.setFixedTime(new Date("2026-12-25T10:00:00Z"));
    await page.addInitScript(({records,ledger,companies})=>{
      localStorage.setItem("sbk-tools:last-tool","dashboard");
      localStorage.setItem("sbk-tools:records:contract-experience",JSON.stringify(records));
      for(const [key,value] of [["payments-ledger-v1",ledger],["company-directory-v1",companies]])
        localStorage.setItem("sbk-tools:draft:contract-experience:"+key,JSON.stringify({value,savedAt:new Date().toISOString()}));
    },JSON.parse(readFileSync(process.env.SBK_PAYMENT_FIXTURE,"utf8")));
    if(!editor)await page.route(/\/src\/lib\/storage\.ts(?:\?.*)?$/,async route=>{
      const response=await route.fetch();
      const body=(await response.text()).replace("editor: true,","editor: false,");
      await route.fulfill({response,body});
    });
    await page.goto("http://127.0.0.1:1428");
    await page.locator(".dashboard-module").waitFor();
    assert.equal(await page.locator(".workspace-access-chip strong").innerText(),editor?"Режим редактора":"Режим просмотра");
    for(const name of tools) {
      await page.setViewportSize({width:1366,height:768});
      const nav=page.locator(".sidebar").getByRole("button",{name,exact:true});
      await nav.click();
      await page.waitForFunction(()=>document.querySelector(".sidebar [aria-current=page]")!==null);
      assert.equal(await nav.getAttribute("aria-current"),"page");
      await page.waitForTimeout(380);
      for(const [width,height,w,h,p] of matrix){
        await page.setViewportSize({width,height});
        const data=await page.evaluate(async()=>{
          await document.fonts.ready;
          await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
          const pane=document.querySelector(".tool-content:not([hidden])");
          const screen=document.querySelector(".page-symbol")?.dataset.tool;
          const overflow=Math.max(document.documentElement.scrollWidth-innerWidth,pane?pane.scrollWidth-pane.clientWidth:0);
          const controls=window.qaControls();
          return {screen,overflow,controls};
        });
        res.push([data.screen,editor,width,height,w,h,p,data.overflow,data.controls.length]);
        for(const row of data.controls) {
          const key=row.slice(0,5).join("|");
          if(!controls.has(key))controls.set(key,row);
        }
      }
      console.log("Geometry checked",name,editor,res.length);
    }
    await page.close();
  }
  assert.deepEqual(errors,[]);
  assert.equal(res.length,tools.length*matrix.length*2);
  assert.deepEqual(res.filter(x=>x[7]>1).slice(0,10),[]);
}finally{
  emitQa("QA_CONTROLS",[...controls.values()]);
  emitQa("QA_LAYOUT",res);
  await browser.close();
}
