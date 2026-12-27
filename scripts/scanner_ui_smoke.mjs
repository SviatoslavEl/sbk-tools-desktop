// Chromium + real React scanner. Only native dialogs/worker are simulated.
// No real documents, device access, printing, network transfers or actual exports.
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {collectInteractions, emitQa} from "./interaction_probe.mjs";

const {chromium} = createRequire(import.meta.url)("playwright");
const origin = "http://127.0.0.1:1428";
const results = [], assertions = [], failures = [];
const first = "/qa/Акт.pdf", second = "/qa/Лист.png", third = "/qa/Справка.docx";
const files = [first, second, third], folder = "/qa/Результаты";
const browser = await chromium.launch({executablePath:process.env.CHROME_BIN});

// These hooks are added to the served browser responses only. Leave storage
// in browser mode, so viewer/editor journal writes use real fallback logic.
async function installMocks(page, editor) {
  await page.route("**/*", async route => {
    const {origin:host, pathname} = new URL(route.request().url());
    if (host !== origin) return route.abort();
    if (!["/src/lib/files.ts","/src/lib/networkDiagnostics.ts","/src/lib/storage.ts"].includes(pathname))
      return route.continue();
    const response = await route.fetch();
    let body = await response.text();
    if (pathname.endsWith("/storage.ts") && !editor) body = body.replace("editor: true,", "editor: false,");
    if (pathname.endsWith("/files.ts")) {
      body = body.replace('"__TAURI_INTERNALS__" in window', "true")
        .replaceAll("await open({", "await window.scannerQa.open({")
        .replace("return save({", "return window.scannerQa.save({");
    }
    if (pathname.endsWith("/networkDiagnostics.ts"))
      body = body.replace("return nativeInvoke(command, args);",
        "return window.scannerQa.handles(command) ? window.scannerQa.invoke(command, args) : nativeInvoke(command, args);");
    return route.fulfill({response,body});
  });
  await page.addInitScript(() => {
    if (location.origin !== "http://127.0.0.1:1428") return;
    localStorage.setItem("sbk-tools:last-tool","dashboard");
    const calls = [], picks = [];
    // Hold each picker until both clicks have been dispatched, without sleeps.
    const choose = kind => new Promise((resolve,reject) => picks.push({kind,resolve,reject}));
    const canvas = document.createElement("canvas");
    canvas.width = 210; canvas.height = 297;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "white"; ctx.fillRect(0,0,210,297);
    ctx.fillStyle = "black"; ctx.fillText("QA 2026",22,42);
    const image = canvas.toDataURL("image/png");
    const bytes = Uint8Array.from(atob(image.split(",")[1]), letter => letter.charCodeAt(0));
    const qa = window.scannerQa = {
      calls, picks, failOnce:"", denied:false,
      open:options => choose(options.directory ? "folder" : options.multiple ? "many" : "one"),
      save:() => choose("save"),
      handles:cmd => cmd.startsWith("scanner_") || ["read_scanner_preview","read_binary_file","delete_runtime_file","open_scanner_output"].includes(cmd),
      async invoke(cmd,args) {
        const {operation, config} = args || {};
        if (cmd === "scanner_source_revision") return "a".repeat(64);
        if (cmd === "delete_runtime_file" || cmd === "scanner_cancel") return;
        if (cmd === "read_scanner_preview") return bytes;
        if (cmd === "read_binary_file") return qa.stampPng ?? image;
        if (cmd === "scanner_plan_outputs") return args.names.map(name => args.directory + "/" + name);
        if (cmd === "open_scanner_output") {
          calls.push({operation:"open",config:args});
          if (qa.denied) throw Error("Нет доступа к результату");
          return;
        }
        if (cmd !== "scanner_run") throw Error("Unexpected native invocation: " + cmd);
        const pageCount = config.inputPath === "/qa/Акт.pdf" ? 3 : 1;
        const frame = pageIndex => ({pageIndex,pageCount,sourceFingerprint:"b".repeat(64),
          originalBytes:50000,estimatedOutputBytes:40000,pageSizePoints:[595,842],
          outputPath:"/qa/processed-" + pageIndex + ".png",originalPath:"/qa/raw-" + pageIndex + ".png"});
        if (operation === "preview") return frame(config.pageIndex);
        if (operation === "preparePreview") return {pageCount,sourceFingerprint:"b".repeat(64),previews:config.pageIndices.map(frame)};
        calls.push({operation,config:structuredClone(config)});
        if (qa.failOnce === config.inputPath) { qa.failOnce = ""; throw Error("Отказ записи QA"); }
        if (operation === "convert") return {outputPaths:[config.outputDirectory + "/копия-" + config.inputPath.split("/").pop() + "." + config.outputFormat],warnings:[]};
        if (["process","merge"].includes(operation)) return {outputPath:config.outputPath,originalBytes:50000,
          outputBytes:32000,pageCount:config.mergePageOrder?.length || pageCount,
          ocrText:config.ocrEnabled ? "QA OCR 240926" : "",ocrConfidence:92.5,warnings:[]};
        throw Error("Unexpected scanner operation: " + operation);
      }
    };
  });
}

async function exercise(editor, viewport, scenario) {
  const page = await browser.newPage({viewport,locale:"ru-RU",timezoneId:"Europe/Moscow",serviceWorkers:"block"});
  page.setDefaultTimeout(7500);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await collectInteractions(page);
  await installMocks(page,editor);
  const tool = page.locator(".scanner-layout:visible");
  const button = (name,where=tool) => where.getByRole("button",{name,exact:true});
  const tab = name => tool.getByRole("tab",{name,exact:true});
  const calls = op => page.evaluate(op => window.scannerQa.calls.filter(entry => entry.operation === op).map(entry => entry.config),op);
  const journal = () => page.evaluate(() => JSON.parse(localStorage.getItem("sbk-tools:records:scanner") || "[]").map(r => r.payload));
  const check = async (control,kind,label,action,verify) => {
    const desc = await control.evaluate(e => window.qaTarget(e));
    assert.deepEqual(desc.slice(0,2),["scanner",editor ? "Режим редактора" : "Режим просмотра"]);
    try {
      await action(control);
      await verify(control);
      assert.deepEqual(errors,[]);
      results.push([...desc,kind,viewport.width,viewport.height]);
      assertions.push([editor,viewport.width,viewport.height,scenario.name,label]);
    } catch (e) { throw new Error(label + ": " + e.message); }
  };
  const click = (ctl,label,verify) => check(ctl,"click",label,c=>c.click(),verify);
  const select = (ctl,value,label,verify) => check(ctl,"change",label,c=>c.selectOption(value),async c=>{
    assert.equal(await c.inputValue(),value); await verify();
  });
  const switchTab = (name,panel) => click(tab(name),"Вкладка " + name,async c => {
    await panel.waitFor();
    assert.equal(await c.getAttribute("aria-selected"),"true");
    assert.equal(await tool.locator('[role="tab"][aria-selected="true"]').count(),1);
  });
  const pick = (ctl,kind,result,label,verify,fail=false) => check(ctl,"dblclick",label,async c=>{
    await c.dblclick();
    const kinds = await page.evaluate(() => window.scannerQa.picks.map(p=>p.kind));
    assert.deepEqual(kinds,[kind]);
    await page.evaluate(({result,fail})=>{
      const choice = window.scannerQa.picks.shift();
      if (fail) choice.reject(new Error("Нет доступа QA")); else choice.resolve(result);
    },{result,fail});
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(()=>resolve()))));
  },verify);
  try {
    await page.goto(origin);
    await page.locator(".dashboard-module").waitFor();
    await button("Сканер документов",page.locator(".sidebar nav")).click();
    await tool.waitFor();
    assert.equal(await page.locator(".workspace-access-chip strong").innerText(),editor ? "Режим редактора" : "Режим просмотра");
    await scenario({tool,button,check,pick,click,select,switchTab,page,calls,journal,editor});
    assert.deepEqual(errors,[]);
    assert.equal(await page.evaluate(()=>window.scannerQa.picks.length),0);
    if (!editor) assert.deepEqual(await journal(),[]);
    console.log("Scanner Chromium + mock native API PASS",scenario.name,editor,viewport.width,viewport.height);
  } finally { await page.close(); }
}

async function converter({tool,button,pick,click,select,switchTab,page,calls}) {
  const panel = tool.locator("#scanner-converter");
  await switchTab("Конвертер файлов",panel);
  const add=button("Добавить файлы",panel), submit=button("Конвертировать");
  const names = () => panel.locator("li strong").allTextContents();
  const expected = ["Акт.pdf","Лист.png","Справка.docx"];
  await pick(add,"many",[],"Отмена выбора в конвертере",async()=>{
    assert.deepEqual(await names(),[]); assert.ok(await submit.isDisabled());
  });
  await pick(add,"many",["/qa/ошибка.exe"],"Неверный формат отклонён",async()=>{
    await panel.getByRole("alert").filter({hasText:"не поддерживается"}).waitFor();
    assert.deepEqual(await names(),[]);
  });
  await pick(add,"many",[...files,second],"Три источника без повтора",async()=>{
    assert.deepEqual(await names(),expected);
    assert.equal(await panel.getByRole("alert").count(),0);
    assert.match(await panel.locator("li").first().innerText(),/Уже в формате PDF/);
  });
  const format=panel.locator(".scanner-converter-options select").first();
  const dpi=panel.locator(".scanner-converter-options select").nth(1);
  await select(format,"png","PNG исключает уже готовый PNG",async()=>{
    assert.match(await panel.locator("li").nth(1).innerText(),/Уже в формате PNG/);
    assert.equal(await dpi.inputValue(),"150");
  });
  await select(dpi,"300","Разрешение 300 dpi",async()=>assert.ok(await submit.isDisabled()));
  await select(format,"jpeg","JPEG включает все три документа",async()=>{
    assert.equal(await panel.getByText(/Уже в формате/).count(),0); assert.equal(await dpi.inputValue(),"300");
  });
  const choose=button("Выбрать папку");
  await pick(choose,"folder",null,"Запрет доступа не теряет очередь",async()=>{
    await panel.getByRole("alert").filter({hasText:"Нет доступа QA"}).waitFor();
    assert.deepEqual(await names(),expected); assert.ok(await submit.isDisabled());
  },true);
  await pick(choose,"folder",folder,"Повтор выбора папки",async()=>{
    assert.equal(await panel.locator(".scanner-converter-directory small").innerText(),folder);
    assert.equal(await panel.getByRole("alert").count(),0); assert.ok(await submit.isEnabled());
  });
  await click(submit,"Конвертация всех трёх в JPEG 300 через имитацию",async()=>{
    await panel.getByText("Сохранено файлов: 3",{exact:true}).waitFor();
    const sent = await calls("convert");
    assert.deepEqual(sent.map(c=>[c.inputPath,c.outputDirectory,c.outputFormat,c.dpi]),files.map(f=>[f,folder,"jpeg",300]));
    assert.deepEqual(await panel.locator("li small").allTextContents(),expected.map(f=>"копия-"+f+".jpeg"));
  });
  await click(button("Открыть папку",panel),"Открытие выбранной папки, без внешнего вызова",async()=>{
    assert.deepEqual(await calls("open"),[{path:folder,reveal:false}]);
  });
  await select(format,"pdf","Возврат к PDF скрывает разрешение и сбрасывает результаты",async()=>{
    assert.equal(await dpi.count(),0); assert.equal(await panel.locator(".scanner-converter-actions [role=status]").count(),0);
  });
  for (const [name,rest] of [[expected[1],[expected[0],expected[2]]],[expected[2],[expected[0]]],[expected[0],[]]]) {
    await click(button("Убрать "+name),"Удаление из очереди "+name,async()=>{
      assert.deepEqual(await names(),rest);
      if (rest.length<=1) assert.ok(await submit.isDisabled());
    });
  }
}

async function merge({tool,button,pick,click,switchTab,calls,journal,editor}) {
  const details = tool.locator(".scanner-empty-options");
  await click(details.locator("summary"),"Раскрытие вариантов обработки",async()=>{
    assert.equal(await details.evaluate(d=>d.open),true); await button("Объединить несколько файлов").waitFor();
  });
  const add = button("Выбрать несколько файлов");
  await click(button("Объединить несколько файлов"),"Переход к сборке из пустого окна",()=>add.waitFor());
  await pick(add,"many",null,"Отмена выбора файлов объединения",async()=>{
    assert.equal(await tool.locator(".merge-file-row").count(),0); assert.ok(await add.isVisible());
  });
  await pick(add,"many",[...files,third],"Три файла и пять страниц без дубля",async()=>{
    await tool.locator(".merge-page-card").nth(4).waitFor();
    assert.equal(await tool.locator(".merge-file-row").count(),3);
    assert.equal(await tool.locator(".merge-page-card").count(),5);
  });
  const order=async()=>tool.locator(".merge-page-select span").allTextContents();
  for (const [n,name] of [[1,"Акт.pdf"],[3,"Акт.pdf"],[5,"Справка.docx"]]) {
    await click(button("Показать лист "+n),"Выбор листа "+n,async()=>{
      assert.equal(await tool.locator(".merge-preview-caption strong").innerText(),name);
      assert.equal(await tool.locator(".merge-page-card.active .merge-page-select").getAttribute("aria-label"),"Показать лист "+n);
      assert.equal(await tool.locator(".merge-preview-caption span").innerText(),"Исходная страница "+(n===3?3:1));
    });
  }
  await click(button("Переместить лист 5 в начало"),"Перенос последнего листа в начало",async()=>{
    assert.deepEqual(await order(),["Справка.docx","Акт.pdf","Акт.pdf","Акт.pdf","Лист.png"]);
    assert.ok(await button("Переместить лист 1 выше").isDisabled());
  });
  await click(button("Переместить лист 2 ниже"),"Сдвиг исходного первого листа",async()=>{
    assert.deepEqual(await tool.locator(".merge-page-select small").allTextContents(),[1,2,1,3,1].map(n=>"Исходная стр. "+n));
  });
  const save = button("Объединить 5 стр. из 3 файлов");
  await pick(save,"save",null,"Отмена сохранения сохраняет порядок",async()=>{
    assert.deepEqual(await calls("merge"),[]); assert.equal((await order())[0],"Справка.docx");
  });
  await pick(save,"save",folder+"/общий.pdf","Сверка порядка страниц на границе API",async()=>{
    await tool.getByText(/Объединённый PDF готов/).waitFor();
    const sent=await calls("merge");
    assert.equal(sent.length,1); assert.deepEqual(sent[0].inputPaths,files);
    assert.deepEqual(sent[0].mergePageOrder.map(i=>[i.sourceIndex,i.pageIndex]),[[2,0],[0,1],[0,0],[0,2],[1,0]]);
    assert.equal(sent[0].outputPath,folder+"/общий.pdf");
    assert.deepEqual((await journal()).map(r=>[r.inputType,r.status]),editor?[["MERGE","completed"]]:[]);
  });
  await switchTab("Обработка документа",tool.locator(".scanner-document-empty"));
  await switchTab("Объединение файлов",tool.locator(".merge-main-workspace"));
  assert.equal((await order())[0],"Справка.docx");
  await click(button("Удалить файл 2 из объединения"),"Удаление среднего источника",async()=>{
    assert.deepEqual(await order(),["Справка.docx","Акт.pdf","Акт.pdf","Акт.pdf"]);
    assert.equal(await tool.locator(".ready-panel").count(),0);
  });
  await click(button("Очистить"),"Сброс списка объединения",async()=>{
    await add.waitFor(); assert.equal(await tool.locator(".merge-page-card").count(),0);
  });
}

async function batch({tool,button,pick,click,page,calls,journal,editor}) {
  const box=tool.locator(".scanner-empty-options");
  await click(box.locator("summary"),"Раскрытие пакетной обработки",()=>button("Пакетная обработка",box).waitFor());
  const start=button("Пакетная обработка",box);
  const plan=button("Выбрать папку и проверить имена");
  await pick(start,"many",[first,second,first,third],"Пакет исключает повтор",async()=>{
    await plan.waitFor(); await tool.getByText("Выбрано файлов: 3",{exact:true}).waitFor();
  });
  const rows=tool.locator(".scanner-controls .scanner-output-plan li");
  await pick(plan,"folder",null,"Отмена выбора папки не очищает пакет",async()=>{
    assert.equal(await rows.count(),0); assert.ok(await plan.isEnabled());
    assert.ok(await tool.getByText("Выбрано файлов: 3",{exact:true}).isVisible());
  });
  await pick(plan,"folder",folder,"Имена результатов для всех трёх файлов",async()=>{
    await rows.nth(2).waitFor();
    assert.deepEqual(await rows.locator("strong").allTextContents(),["Акт","Лист","Справка"].map(f=>f+" — обработано.pdf"));
    assert.deepEqual(await rows.locator("small").allTextContents(),Array(3).fill("Ожидает"));
  });
  await page.evaluate(path=>{ window.scannerQa.failOnce=path; },second);
  const startSave=button("Сохранить неготовые файлы");
  await click(startSave,"Ошибка средней строки сохраняет два успешных результата",async()=>{
    await tool.locator(".ready-panel").filter({hasText:"Сохранена часть пакета"}).waitFor();
    const statuses=await rows.locator("small").allTextContents();
    assert.equal(statuses[0],"Готово"); assert.equal(statuses[2],"Готово");
    assert.match(statuses[1],/Не сохранён.*Отказ записи QA/);
    const sent=await calls("process");
    assert.deepEqual(sent.map(c=>c.inputPath),files);
    assert.ok(sent.every(c=>c.outputPolicy==="no-clobber"));
  });
  await click(button("Повторить неготовые файлы"),"Повтор только строки с ошибкой",async()=>{
    await tool.locator(".ready-panel").filter({hasText:"Пакет готов"}).waitFor();
    const sent=await calls("process");
    assert.deepEqual(sent.map(c=>c.inputPath),[...files,second]);
    assert.deepEqual(sent[3],sent[1]);
    assert.deepEqual(await rows.locator("small").allTextContents(),Array(3).fill("Готово"));
    assert.ok(await startSave.isDisabled());
    assert.deepEqual((await journal()).map(r=>[r.status,r.pageCount]),editor?[["completed",3],["partial",2]]:[]);
  });
  await click(button("Печать"),"Выбор одного PDF для печати",async()=>{
    const choices=page.getByRole("dialog",{name:"Печать PDF"}).locator("option");
    assert.deepEqual(await choices.allTextContents(),await rows.locator("strong").allTextContents());
  });
  const print=page.getByRole("dialog",{name:"Печать PDF"});
  await click(button("Отмена",print),"Отмена печати без отправки",async()=>{
    await print.waitFor({state:"hidden"}); assert.ok(await tool.locator(".ready-panel").isVisible());
    assert.equal((await calls("process")).length,4);
  });
}

async function facsimileKeyboard({tool,button,check,pick,click,page,editor}) {
  const active = tool.getByRole("button",{name:/^Факсимиле: перемещайте/});
  const saved = button("Изменить зафиксированное факсимиле Метка QA.png");
  const preset = tool.getByRole("textbox",{name:"Название пресета",exact:true});
  const settle = () => page.evaluate(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const position = mark => mark.evaluate(el => {
    const sheet = el.closest(".document-page").getBoundingClientRect();
    const box = el.getBoundingClientRect();
    return {x:(box.left-sheet.left)/sheet.width, y:(box.top-sheet.top)/sheet.height,
      width:box.width/sheet.width, height:box.height/sheet.height,
      focused:document.activeElement===el, focusTag:document.activeElement?.tagName,focusClass:document.activeElement?.className};
  });
  const samePlacement = (a,b,dx=0) => {
    assert.ok(Math.abs(a.x+dx-b.x)<0.0005,"Unexpected horizontal displacement");
    for (const key of ["y","width","height"]) assert.ok(Math.abs(a[key]-b[key])<0.0005,key);
  };
  // Run every entry path even if one of them fails to transfer keyboard focus.
  const misses = [];
  const nudge = async source => {
    await active.waitFor();
    await settle();
    const before = await position(active);
    try {
      // Locator.press() would focus the stamp and hide the very defect under test.
      await check(active,"Shift+ArrowLeft",source,()=>page.keyboard.press("Shift+ArrowLeft"),async()=>{
        await settle();
        const after = await position(active);
        console.log("QA_SCANNER_NUDGE",JSON.stringify({editor,viewport:page.viewportSize(),source,before,after}));
        assert.ok(before.focused && after.focused,"Фокус вне факсимиле");
        samePlacement(before,after,-0.01);
      });
    } catch (e) { misses.push(e.message); }
  };
  await pick(button("Выбрать файл"),"one",first,"Открыть лист для факсимиле",async()=>{
    await tool.getByRole("img",{name:"Обработка страницы 1",exact:true}).waitFor();
    await button("Добавить факсимиле").waitFor();
  });
  await page.evaluate(()=>{
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 128;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#143fb1";
    ctx.fillRect(0,0,128,128);
    window.scannerQa.stampPng = canvas.toDataURL("image/png");
    window.scannerQa.focusTrace = [];
    document.addEventListener("focusin",event=>window.scannerQa.focusTrace.push([event.target.tagName,event.target.className]),true);
  });
  await pick(button("Добавить факсимиле"),"one","/qa/Метка QA.png","Добавить одноцветную метку",async()=>{
    await active.waitFor();
    assert.deepEqual(await active.locator("img").evaluate(async img=>{
      await img.decode(); return [img.naturalWidth,img.naturalHeight];
    }),[128,128]);
    assert.equal(await button("Сохранить готовый пресет").isEnabled(),editor);
  });
  const commit = async name => {
    const current = await position(active);
    await click(button(name),name+" без смещения и дублирования",async()=>{
      await saved.waitFor();
      assert.equal(await active.count(),0);
      assert.equal(await saved.count(),1);
      samePlacement(current,await position(saved));
    });
  };
  await nudge("После добавления");
  console.log("QA_SCANNER_FOCUS",JSON.stringify(await page.evaluate(()=>window.scannerQa.focusTrace)));
  await commit("Зафиксировать");
  await click(button("Изменить",tool.locator(".facsimile-saved-row")),"Изменить через список",()=>active.waitFor());
  await nudge("После кнопки «Изменить»");
  const unsaved = await position(active);
  await click(button("Изменить",tool.locator(".facsimile-saved-row")),"Продолжить редактирование той же метки",async()=>{
    await settle();
    const again = await position(active);
    assert.ok(again.focused);
    samePlacement(unsaved,again);
  });
  await nudge("Повторное редактирование без потери положения");
  await commit("Сохранить изменения");
  await click(saved,"Открыть факсимиле на листе",()=>active.waitFor());
  await nudge("После щелчка по зафиксированной метке");
  for (const drag of [false,true]) {
    const label = drag ? "" : "Метка «Отдел» № 12.5 / QA " + "Данные ".repeat(24);
    const beforeName = await position(active);
    await click(preset,"Фокус на названии пресета",async field=>{
      await settle();
      assert.ok(await field.evaluate(e=>document.activeElement===e));
      assert.equal((await position(active)).focused,false);
    });
    await check(preset,"input",drag?"Очистить название пресета":"Ввести длинное название и выделить последний символ",field=>field.fill(label),async field=>{
      if (label) {
        await page.keyboard.press("End");
        await page.keyboard.press("Shift+ArrowLeft");
        assert.deepEqual(await field.evaluate(el=>[el.selectionStart,el.selectionEnd]),[label.length-1,label.length]);
      }
      await settle();
      assert.equal(await field.inputValue(),label);
      assert.ok(await field.evaluate(e=>document.activeElement===e));
      samePlacement(beforeName,await position(active));
      assert.equal(await button("Сохранить готовый пресет").isEnabled(),editor);
    });
    await active.scrollIntoViewIfNeeded();
    // Click the ink away from the rotate and resize handles.
    const point = await active.evaluate(el=>{
      const box = el.getBoundingClientRect();
      const x = Math.round(box.left+box.width*.22), y = Math.round(box.top+box.height*.65);
      return {x,y,hit:document.elementFromPoint(x,y)===el};
    });
    assert.ok(point.hit,"Точка ввода вне метки");
    const before = await position(active);
    await page.mouse.move(point.x,point.y);
    await page.mouse.down();
    if (drag) await page.mouse.move(point.x-16,point.y,{steps:4});
    await page.mouse.up();
    await settle();
    const moved = await position(active);
    if (drag) assert.ok(moved.x<before.x-0.005,"Перетаскивание не сдвинуло факсимиле влево");
    else samePlacement(before,moved);
    await nudge(drag?"После перетаскивания":"После щелчка по активной метке");
  }
  await commit("Сохранить изменения");
  const persisted = await position(saved);
  await pick(button("Добавить факсимиле"),"one","/qa/Вторая QA.png","Добавить вторую метку",()=>active.waitFor());
  await settle();
  const added = await position(active);
  assert.ok(Math.abs(added.x-persisted.x) > .01);
  const edit = button("Изменить",tool.locator(".facsimile-saved-row"));
  for (const accept of [false,true]) {
    const questions = [];
    page.once("dialog",async d=>{
      questions.push([d.type(),d.message()]);
      if (accept) await d.accept(); else await d.dismiss();
    });
    await click(edit,accept?"Подтверждена смена метки":"Отмена смены сохраняет вторую метку",async()=>{
      await settle();
      assert.equal(questions.length,1);
      assert.equal(questions[0][0],"confirm");
      assert.match(questions[0][1],/факсимиле/);
      assert.equal(await tool.locator(".facsimile-saved-row").count(),1);
      assert.equal(await saved.count(),accept?0:1);
      samePlacement(accept?persisted:added,await position(active));
    });
  }
  await nudge("После подтверждения смены метки");
  assert.deepEqual(misses,[]);
}

async function documentSettings({tool,button,check,pick,click,select,page,calls,journal,editor}) {
  const open=button("Выбрать файл");
  await pick(open,"one",null,"Отмена открытия оставляет стартовый экран",async()=>{
    assert.ok(await open.isVisible()); assert.equal(await tool.locator(".scanner-controls").count(),0);
  });
  await pick(open,"one",null,"Отказ доступа при открытии",async()=>{
    await tool.locator(".scanner-error").filter({hasText:"Нет доступа QA"}).waitFor();
    assert.ok(await open.isEnabled()); assert.equal(await tool.locator(".ready-panel").count(),0);
  },true);
  const ready=async (n,mode="Обработка")=>{
    await page.waitForFunction(([n,mode])=>{
      const img=document.querySelector(".scanner-layout .page-image");
      return img?.complete && img.naturalWidth===210 && img.alt===mode+" страницы "+n
        && !document.querySelector(".scanner-layout .preview-loader");
    },[n,mode]);
  };
  await pick(button("Повторить выбор файла",tool.locator(".scanner-error")),"one",first,"Повторное открытие и загрузка трёхстраничной модели",async()=>{
    await ready(1); assert.equal(await tool.locator(".page-strip button").count(),3);
    assert.equal(await tool.locator(".scanner-error").count(),0);
  });
  // Synthetic layout events exercise the React handler, not a physical OS layout.
  const historyKey = (control, shiftKey=false) => control.evaluate((element, {shiftKey, metaKey}) => {
    const event = new KeyboardEvent("keydown", {key:shiftKey?"Я":"я",code:"KeyZ",ctrlKey:!metaKey,metaKey,shiftKey,bubbles:true,cancelable:true});
    element.dispatchEvent(event);
    return event.defaultPrevented;
  },{shiftKey,metaKey:editor});
  const contrast=tool.locator(".preset-grid button").filter({hasText:"Контрастный"});
  const selectedPreset=async text=>{
    await tool.locator(".preset-grid button.selected strong").filter({hasText:text}).waitFor();
    await ready(1);
  };
  await click(contrast,"Смена пресета перед отменой",()=>selectedPreset("Контрастный"));
  for (const redo of [false,true,false]) {
    const label=(editor?"Cmd":"Ctrl")+(redo?"+Shift":"")+"+Я";
    await check(contrast,label,"История пресетов. "+label,async control=>{
      assert.equal(await historyKey(control,redo),true);
    },()=>selectedPreset(redo?"Контрастный":"Офисный скан"));
  }
  const header=tool.locator(".scanner-workspace-header");
  await click(button("Показать оригинал"),"Оригинал блокирует инструменты",async()=>{
    await ready(1,"Оригинал"); assert.ok(await button("Маркер").isDisabled());
  });
  await click(button("Показать обработку"),"Вернуться к обработке",async()=>{
    await ready(1); assert.ok(await button("Маркер").isEnabled());
  });
  await click(button("На весь экран"),"Полноэкранный режим",async()=>{
    await tool.locator(".fullscreen-preview").waitFor(); await button("Закрыть полный экран").waitFor();
  });
  await click(button("Закрыть полный экран"),"Возврат из полноэкранного режима",async()=>{
    assert.equal(await tool.locator(".fullscreen-preview").count(),0); await ready(1);
  });
  const zoom=header.locator(".zoom-value");
  const old=await zoom.innerText();
  await click(button("Увеличить масштаб"),"Увеличение масштаба",async()=>assert.notEqual(await zoom.innerText(),old));
  await click(button("Уменьшить масштаб"),"Возврат к прежнему масштабу",async()=>assert.equal(await zoom.innerText(),old));
  for (const n of [2,3,1]) {
    await click(button(String(n),tool.locator(".page-strip")),"Переход к странице "+n,async()=>{
      await ready(n); assert.equal(await tool.locator(".page-strip .active").innerText(),String(n));
    });
  }
  const opts=tool.locator(".scanner-controls");
  const checkbox=caption=>opts.locator("label.checkbox-row").filter({hasText:caption}).locator("input");
  const ocr=checkbox("Поисковый OCR"), language=opts.locator("label").filter({hasText:"Языки OCR"}).locator("select");
  await click(ocr,"OCR включает выбор языка",async()=>{
    assert.ok(await ocr.isChecked()); assert.equal(await language.inputValue(),"rus+eng");
  });
  await select(language,"rus","Выбор русского языка",async()=>assert.ok(await ocr.isChecked()));
  assert.equal(await historyKey(language),false);
  assert.equal(await language.inputValue(),"rus");
  await click(ocr,"Выключение OCR убирает язык",async()=>{
    assert.equal(await language.count(),0); assert.ok(!await ocr.isChecked());
  });
  await click(ocr,"Повторное включение сохраняет язык",async()=>assert.equal(await language.inputValue(),"rus"));
  const pdfa=checkbox("Архивный PDF/A-2b");
  await click(pdfa,"Включение PDF/A",async()=>assert.ok(await pdfa.isChecked()));
  const compression=opts.locator(".compression-controls select");
  const fine=opts.locator("details").filter({has:page.getByText("Точная настройка",{exact:true})});
  await click(fine.locator("summary"),"Раскрытие точной настройки",()=>fine.locator("input").waitFor());
  for (const [mode,dpi,quality] of [["maximum",96,35],["strong",150,72],["balanced",200,84]]) {
    await select(compression,mode,"Профиль сжатия "+mode,async()=>{
      assert.equal(await fine.locator("select").inputValue(),String(dpi));
      assert.equal(await fine.locator("input").inputValue(),String(quality));
    });
  }
  const draft=checkbox("Черновик настроек");
  await click(draft,"Временный черновик содержит настройки без изображения",async()=>{
    await page.waitForFunction(()=>sessionStorage.getItem("sbk.scanner.session-draft.v1")!==null);
    const data=await page.evaluate(()=>JSON.parse(sessionStorage.getItem("sbk.scanner.session-draft.v1")));
    assert.equal(data.inputPath,first); assert.equal(data.settings.ocrLanguages,"rus");
    assert.equal(JSON.stringify(data).includes("data:image/"),false);
  });
  await click(draft,"Отключение черновика очищает запись",async()=>{
    assert.equal(await page.evaluate(()=>sessionStorage.getItem("sbk.scanner.session-draft.v1")),null);
  });
  await click(button("Маркер"),"Выбор инструмента Маркер",async c=>assert.equal(await c.getAttribute("aria-pressed"),"true"));
  await click(button("Цвет нового маркера: Зелёный"),"Смена цвета маркера",async c=>{
    assert.equal(await c.getAttribute("aria-pressed"),"true");
    assert.equal(await button("Цвет нового маркера: Жёлтый").getAttribute("aria-pressed"),"false");
  });
  await check(tool.locator(".document-page"),"Enter","Маркер с клавиатуры",c=>c.press("Enter"),async()=>{
    await tool.locator(".annotation-overlay.marker").waitFor();
    assert.equal(await tool.locator(".annotation-overlay.marker").count(),1);
    assert.equal(await button("Маркер").getAttribute("aria-pressed"),"false");
  });
  const pages=tool.locator(".scanner-pages-panel"), order=()=>pages.locator(".page-editor > div button").allTextContents();
  await click(pages.locator("summary"),"Открытие параметров страниц",async()=>{
    assert.deepEqual(await order(),["1","2","3"]); assert.equal(await pages.evaluate(d=>d.open),true);
  });
  await click(button("Позже →"),"Перенос первой страницы на второе место",async()=>assert.deepEqual(await order(),["2","1","3"]));
  await click(button("← Раньше"),"Возврат первой страницы",async()=>assert.deepEqual(await order(),["1","2","3"]));
  await click(button("↷ 90°"),"Поворот страницы",async()=>assert.deepEqual(await order(),["1 · 90°","2","3"]));
  await click(button("↶ 90°"),"Обратный поворот",async()=>assert.deepEqual(await order(),["1","2","3"]));
  const mode=pages.locator(".output-page-selection select");
  const range=pages.getByPlaceholder("1-3, 5, 8-10");
  const save=button("Сохранить PDF");
  await select(mode,"range","Пустой диапазон блокирует сохранение",async()=>{
    assert.equal(await range.getAttribute("aria-invalid"),"true"); assert.ok(await save.isDisabled());
  });
  for (const [value,message] of [["0","начинается с 1"],["3-1","Обратный"],["4","отсутствует"],["1,1","повторно"],["Акт","Некорректный"]]) {
    await check(range,"input","Ошибка диапазона "+value,c=>c.fill(value),async c=>{
      assert.equal(await c.inputValue(),value); assert.ok(await save.isDisabled());
      assert.ok((await pages.locator("summary").innerText()).includes(message));
    });
  }
  await check(range,"input","Корректный диапазон после ошибки",c=>c.fill("3, 1"),async c=>{
    assert.equal(await c.getAttribute("aria-invalid"),"false"); assert.ok(await save.isEnabled());
  });
  await select(mode,"blocks","Переключение на блоки",async()=>{
    assert.equal(await pages.getByLabel("Страницы блока 1").inputValue(),"1-3");
  });
  await click(button("Добавить блок"),"Пустой второй блок блокирует сохранение",async()=>{
    assert.equal(await pages.locator(".split-block-row").count(),2); assert.ok(await button("Сохранить блоки PDF").isDisabled());
  });
  await click(button("Удалить блок 2"),"Удаление пустого блока",async()=>{
    assert.equal(await pages.locator(".split-block-row").count(),1); assert.ok(await button("Сохранить блоки PDF").isEnabled());
  });
  await select(mode,"range","Возврат к ранее введённому диапазону",async()=>assert.equal(await range.inputValue(),"3, 1"));
  await pick(save,"save",null,"Отмена сохранения не запускает обработку",async()=>{
    assert.deepEqual(await calls("process"),[]); assert.deepEqual(await journal(),[]);
    assert.equal(await range.inputValue(),"3, 1");
  });
  const output=folder+"/Акт с разметкой.pdf";
  await pick(save,"save",output,"Одно сохранение с настройками и разметкой через имитацию",async()=>{
    await tool.locator(".ready-panel").filter({hasText:"PDF готов"}).waitFor();
    const sent=await calls("process");
    assert.equal(sent.length,1);
    const cfg=sent[0];
    assert.equal(cfg.outputPath,output); assert.equal(cfg.inputPath,first);
    assert.deepEqual(cfg.pageOrder,[2,0]); assert.ok(cfg.ocrEnabled && cfg.pdfaEnabled);
    assert.equal(cfg.ocrLanguages,"rus"); assert.deepEqual(cfg.settings,{dpi:200,jpeg_quality:84});
    assert.deepEqual(cfg.annotations.map(a=>[a.kind,a.color,a.pages]),[["marker","#70d69b",[0]]]);
    const records=await journal();
    assert.deepEqual(records.map(r=>[r.inputType,r.status,r.pageCount]),editor?[["PDF","completed",2]]:[]);
    assert.equal(JSON.stringify(records).includes("QA OCR 240926"),false);
  });
  const details=tool.locator(".scanner-result-details");
  await click(details.locator(":scope > summary"),"Сведения о результате OCR",()=>details.locator(".ocr-result").waitFor());
  await click(details.locator(".ocr-result summary"),"Показ распознанного текста из имитации",async()=>{
    assert.equal(await details.locator("textarea").inputValue(),"QA OCR 240926");
    assert.ok(await details.locator("textarea").evaluate(t=>t.readOnly));
  });
  await page.evaluate(()=>{window.scannerQa.denied=true;});
  await click(button("Открыть PDF"),"Отказ при открытии сохраняет готовый результат",async()=>{
    await tool.locator(".scanner-result-action-error").waitFor();
    assert.equal(await tool.locator(".scanner-result-path").innerText(),output);
    assert.equal((await calls("process")).length,1);
  });
  await page.evaluate(()=>{window.scannerQa.denied=false;});
  await click(button("Открыть папку",tool.locator(".ready-panel")),"Переход к файлу без повторного сохранения",async()=>{
    await tool.locator(".scanner-result-action-error").waitFor({state:"hidden"});
    assert.deepEqual(await calls("open"),[{path:output,reveal:false},{path:output,reveal:true}]);
    assert.equal((await calls("process")).length,1);
  });
}

try {
  for (const editor of [false,true]) {
    for (const viewport of [{width:1366,height:768},{width:1024,height:640},{width:1920,height:1080}]) {
      for (const scenario of [converter, merge, batch, documentSettings, facsimileKeyboard]) {
        try { await exercise(editor,viewport,scenario); }
        catch (error) {
          const info=[scenario.name,editor,viewport.width,viewport.height,error.message.slice(0,600)];
          failures.push(info); console.error("Scanner assertion failed",JSON.stringify(info));
        }
      }
    }
  }
  assert.deepEqual(failures,[]);
} finally {
  emitQa("QA_VERIFIED",results);
  emitQa("SCANNER_ASSERTIONS",assertions);
  await browser.close();
}
