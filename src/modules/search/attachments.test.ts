import {expect, it, vi} from "vitest";
import {bindSources,scanSources,targets,withDocumentFields} from "./attachments";
import {chatExcerpt,searchEntries,type SearchEntry} from "./index";
import type {invoke} from "../../lib/networkDiagnostics";
const sha256="d".repeat(64);
const entry:SearchEntry={id:"1",tool:"staff",title:"Тест",fields:[],archived:false,updatedAt:"1",restricted:false};
const ref={relativePath:"attachments/staff/1/test.jpg",fileName:"test.jpg",sha256};
const extraction={sha256,fragments:[{text:"Проверка содержимого",locator:"Страница 7 · OCR"}],warnings:["OCR"]};
it("looks up documents offline, preserves locator, rechecks digest, never exposes text to chat",async()=>{
 const source=bindSources({...entry},{documents:[ref]});
 const files=targets([source],false);
 const fetcher=vi.fn().mockResolvedValueOnce(extraction).mockResolvedValueOnce({sha256,unchanged:true}).mockResolvedValueOnce({...extraction,sha256:"e".repeat(64)});
 const controller=new AbortController();
 const notify=vi.fn();
 const cache=new Map();
 for(let i=0;i<2;i++){
  const result=await scanSources(files,controller.signal,notify,cache,fetcher as typeof invoke);
  const hits=searchEntries(withDocumentFields([source],result!),"содержимого");
  expect(hits[0].snippet).toContain("[test.jpg · Страница 7 · OCR]");
  expect(chatExcerpt(hits[0])).toBeUndefined();
  expect(notify.mock.lastCall?.[0]).toMatchObject({incomplete:1,processed:1,total:1});
 }
 expect(fetcher.mock.calls[1][1].config).toMatchObject({searchOcr:true,knownSha256:sha256,searchAttachment:ref.relativePath});
 expect((await scanSources(files,controller.signal,notify,cache,fetcher as typeof invoke))?.size).toBe(0);
 expect(notify.mock.lastCall?.[0].skipped).toEqual({"Вложение изменено":1});
});
it("rejects links to other modules, paths and bad hashes and honors cancellation",async()=>{
 const source=bindSources({...entry},{documents:[{...ref,relativePath:"attachments/contracts/1/x.jpg"},{...ref,relativePath:"attachments/staff/../x.jpg"},{...ref,sha256:""}]});
 const files=targets([source],false);
 const fetcher=vi.fn();
 const controller=new AbortController();
 await scanSources(files,controller.signal,vi.fn(),new Map(),fetcher as typeof invoke);
 expect(fetcher).not.toHaveBeenCalled();
 controller.abort();
 expect(await scanSources(files,controller.signal,vi.fn(),new Map(),fetcher as typeof invoke)).toBeNull();
});
