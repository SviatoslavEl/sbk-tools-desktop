// Real browser dialogs and event handling, disposable preview adapter only.
import { strict as assert } from "node:assert";

export async function testBackupActivity(browser, width, height, viewer = false) {
  const page = await browser.newPage({ viewport: { width, height }, locale: "ru-RU", reducedMotion: "reduce" });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  try {
    await page.route(/\/src\/lib\/storage\.ts(?:\?.*)?$/, async route => {
      const response = await route.fetch();
      let body = (await response.text()).replace(/async function (createBackup|listBackups|verifyBackup)\([^)]*\)\s*\{/g,
        (head, name) => head + (name === "listBackups" ? "return window.copies || [];" :
        "return new Promise((resolve,reject) => { window.actionCount=(window.actionCount||0)+1; window.pendingBackup={resolve,reject}; });"));
      if (viewer) body = body.replace("editor: true,", "editor: false,");
      await route.fulfill({ response, body });
    });
    if (viewer) await page.addInitScript(() => {
      window.copies=[{fileName:"qa-"+"длинноеимя".repeat(12)+".sbkbackup",path:"qa.sbkbackup",sizeBytes:132688*1024,modifiedAt:new Date().toISOString()}];
    });
    await page.goto("http://127.0.0.1:1428");
    const button = name => page.getByRole("button", {name,exact:true});
    await page.locator(".sidebar nav").getByRole("button",{name:"Настройки",exact:true}).click();
    await button("Резервные копии").click();
    const create = button("Создать резервную копию");
    const active = page.locator(".backup-activity");
    const plan = viewer ? [["verify",false]] : [["create",true],["create",false],["verify",true],["verify",false]];
    if (viewer) {
      await page.locator(".workspace-access-chip strong").filter({hasText:"Режим просмотра"}).waitFor();
      const verify = button("Проверить");
      await verify.waitFor();
      assert.equal(await verify.isEnabled(),true);
      assert.ok(await page.locator(".backup-list").evaluate(el=>el.clientWidth>=el.scrollWidth-1));
      assert.ok((await page.locator(".backup-list").innerText()).includes("129,6 МБ"));
      for (const label of ["Закрепить","Удалить"]) {
        const disabled = page.locator(".backup-list").getByRole("button",{name:label,exact:true});
        assert.equal(await disabled.isDisabled(),true);
        assert.notEqual(await disabled.evaluate(e=>getComputedStyle(e).color),await verify.evaluate(e=>getComputedStyle(e).color));
      }
    }
    for (const [operation,error] of plan) {
      const command = operation === "create" ? create : button("Проверить");
      await command.click();
      await active.waitFor();
      assert.equal(await active.getAttribute("data-operation"),operation);
      assert.equal(await command.isDisabled(),true);
      assert.equal(await create.isDisabled(),true);
      assert.equal(await active.locator(".backup-activity-spinner").count(),1);
      const timer=active.getByRole("timer");
      await timer.filter({hasText:/\d+:[0-5][1-9]/}).waitFor();
      assert.ok(await timer.isVisible());
      assert.ok(await active.evaluate(node=>node.clientWidth >= node.scrollWidth-1));
      await page.evaluate(fail=>{
        const pending = window.pendingBackup;
        delete window.pendingBackup;
        if (fail) { pending.reject(new Error("QA-FILE-BUSY"));return; }
        window.copies=[{fileName:"qa.sbkbackup",path:"qa.sbkbackup",sizeBytes:1048576,modifiedAt:new Date().toISOString()}];
        pending.resolve({...window.copies[0],modules:["staff"],files:4,unpackedBytes:1048576,missingLinks:0});
      },error);
      await active.waitFor({state:"detached"});
      assert.equal(await create.isEnabled(),!viewer);
      const notice = operation==="create" ? page.locator(".settings-module > .notice") : page.locator(".backup-surface .notice");
      if (viewer) await notice.filter({hasText:"не записывается в общий журнал"}).first().waitFor();
      await notice.filter({hasText:error?"QA-FILE-BUSY":operation==="create"?"qa.sbkbackup":"Повреждений не обнаружено"}).first().waitFor();
    }
    assert.equal(await page.evaluate(()=>window.actionCount),plan.length);
    assert.deepEqual(errors,[]);
    console.log("QA_BACKUP_TIMER",width,height,viewer?"viewer,blocked actions,session-only result passed":"creation,verification,retry,cleanup passed");
  } finally { await page.context().close(); }
}
