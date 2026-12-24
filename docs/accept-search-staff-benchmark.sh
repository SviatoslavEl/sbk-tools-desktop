#!/usr/bin/env bash
# Run from the repository root. Read only source files and synthetic inputs.
set -euo pipefail
D=$(mktemp -d)
trap 'rm -rf -- "$D"' EXIT
base="${1:-aef2137}"
mkdir -p "$D/before" "$D/after/scanner-worker"
git archive "$base" -- src scanner-worker/src tsconfig.json tsconfig.node.json package.json vite.config.ts | tar -xf - -C "$D/before"
cp -R src tsconfig.json tsconfig.node.json package.json vite.config.ts "$D/after"
cp -R scanner-worker/src "$D/after/scanner-worker"
cat > "$D/check.test.tsx" <<'TS'
import {it,expect,vi} from "vitest";
import {renderToStaticMarkup} from "react-dom/server";
import {StaffRegistry} from "./src/modules/staff/Staff";
import {ContractsRegistry} from "./src/modules/contracts/Contracts";
import {emptyContract} from "./src/modules/contracts/types";
import {emptyStaff,emptyStaffDocument} from "./src/modules/staff/types";
import {recordEntry,searchEntries} from "./src/modules/search/index";
const source=vi.hoisted(()=>({staff:[],"contract-experience":[]}));
vi.mock("./src/hooks/useRecords",()=>({useUiListSnapshot:(id:string)=>({data:{records:source[id]||[], directory:null},loading:false,error:"",reload:vi.fn()}),useRecords:(id:string)=>({records:source[id]||[],loading:false,error:"",reload:vi.fn()})}));
vi.mock("./src/lib/workspaceAccess",async(orig)=>({...await orig(),useWorkspaceAccess:()=>({editor:true,message:""})}));
const rows=(n:number,f:(n:number)=>unknown)=>Array.from({length:n},(_,i)=>({id:String(i),title:"Test "+i,archived:false,createdAt:"",updatedAt:"",payload:f(i)}));
source.staff=rows(82,i=>({...emptyStaff(),fullName:"Сотрудник "+i,documents:Array.from({length:10},(_,j)=>({...emptyStaffDocument(),name:j%2?"CISSP":"OSCP",expiresDate:"2028-01-01",relativePath:"attachments/staff/"+i+"/"+j+".pdf"}))}));
source["contract-experience"]=rows(122,i=>({...emptyContract(),number:String(i),subject:i%2?"Пентест":"Работы по договору",stage:"Выполнен"}));
function bench(name:string,f:()=>unknown) {
 const result=f();
 if(typeof result==="string")expect(result).toContain("<table");
 const times=[];
 for(let i=0;i<9;i++){
   const t=performance.now();
   f();
   times.push(performance.now()-t);
 }
 console.log(name,times.sort((a,b)=>a-b)[4].toFixed(2));
}
it("synthetic SSR",()=>{
 bench("staff",()=>renderToStaticMarkup(<StaffRegistry/>));
 bench("contracts",()=>renderToStaticMarkup(<ContractsRegistry/>));
 const prep=()=>[...source.staff.map(r=>recordEntry(r,"staff")),...source["contract-experience"].map(r=>recordEntry(r,"contracts"))];
 bench("prepare",prep);
 const index=prep();
 bench("50 searches on 204 rows 820 attachments",()=>{for(let i=0;i<50;i++)expect(searchEntries(index,i%2?"CISSP":"Пентест").length).toBe(i%2?82:61);});
});
TS
cat > "$D/sample.py" <<'PY'
from time import perf_counter
from pathlib import Path
from statistics import median
from tempfile import TemporaryDirectory
from scandocument.extraction import extract_document
from reportlab.pdfgen.canvas import Canvas
from PIL import Image,ImageFont,ImageDraw
from inspect import signature
after='search_ocr' in signature(extract_document).parameters
print("after",after)
def bench(name,fn,n=5):
    durations=[]
    for i in range(n):
        t=perf_counter()
        fn()
        durations.append(1000*(perf_counter()-t))
    print(name,round(median(durations),2),"ms")
with TemporaryDirectory() as work:
    paths=[]
    for n in range(100):
        p=Path(work)/("synthetic"+str(n)+".pdf")
        doc=Canvas(str(p))
        doc.drawString(40,100,"Example test. Penetration testing 2026 number "+str(n))
        doc.showPage()
        doc.save()
        paths.append(p)
    options={"search_ocr":True} if after else {}
    output=[extract_document(p,**options) for p in paths]
    assert all("testing" in r["extractedText"] for r in output)
    bench("first100",lambda:[extract_document(p,**options) for p in paths])
    bench("repeat100",lambda:[extract_document(p,**options,known_sha256=r["sha256"]) if after else extract_document(p) for p,r in zip(paths,output)])
    img=Image.new("RGB",(1500,800),"white")
    ImageDraw.Draw(img).text((100, 160), "Аудит ИБ 2026\nCertificate CISSP\nPenetration testing", fill="black", font=ImageFont.truetype("scanner-worker/resources/fonts/NotoSans-Regular.ttf",72))
    scanned=Path(work)/"scan.pdf"
    img.save(scanned,resolution=200)
    initial=extract_document(scanned,**options)
    print("scan",initial["extractedText"])
    bench("scan",lambda:extract_document(scanned,**options),3)
    bench("scan-repeat",lambda:extract_document(scanned,**options,known_sha256=initial["sha256"]) if after else extract_document(scanned),3)
PY
for tree in before after; do
  echo "$tree"
  ln -s "$PWD/node_modules" "$D/$tree/node_modules"
  cp "$D/check.test.tsx" "$D/$tree/"
  (cd "$D/$tree"; ./node_modules/.bin/vitest run --testTimeout=60000 check.test.tsx)
done
for tree in before after; do
  SCANDOCUMENT_RESOURCE_ROOT="$PWD/scanner-worker/resources" PYTHONPATH="$D/$tree/scanner-worker/src" .venv-scanner/bin/python "$D/sample.py"
done
