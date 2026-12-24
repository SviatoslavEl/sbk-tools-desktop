/** Synthetic invitation → saved procurement → live pricing → actual public export DTO. */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { initialCalculatorData } from "../src/modules/calculator/types.ts";
import { emptyProcurement, emptyScenario, normalizeProcurement } from "../src/modules/procurement/types.ts";
import { withScenarioQuote } from "../src/modules/procurement/domain.ts";
import { readMail, mergeInvitation } from "../src/modules/procurement/sources.ts";
import { createProposal } from "../src/modules/proposals/defaults.ts";
import { buildProposalDocumentPublic } from "../src/modules/proposals/exportPublic.ts";
import { proposalFromCalculator, proposalFromProcurement } from "../src/modules/proposals/sources.ts";

const directory = process.env.SBK_TEST98_CASES_DIR;
const path = name => join(directory,name);
const save = (name, data) => writeFileSync(path(name), JSON.stringify(data), {flag:"wx"});
const read = name => JSON.parse(readFileSync(path(name),"utf8"));
const [mail] = readMail(readFileSync(path("test.eml"),"utf8"));
const { next: item, conflicts } = mergeInvitation(emptyProcurement(),mail);
assert.deepEqual(conflicts, []);
assert.equal(item.nmc,1950000.25);
assert.equal(item.nmcCurrency,"RUB");
assert.equal(item.submissionDeadline,"2030-01-21");
assert.equal(item.subject,"Тестовая услуга");

for (const [index,[net,rate,vatMinor,grossMinor]] of [
  [787000,22,"17314000","96014000"],
  [787000.25,22,"17314006","96014031"],
  [787004.70,5,"3935024","82635494"],
].entries()) {
  const valid = withScenarioQuote({...emptyScenario(), id:"valid", directCosts:700000, selected:true},net,true,rate);
  const input = {
    ...initialCalculatorData, name:item.subject, mode:"price-to-margin", priceAmountType:"without-vat",
    proposedPrice:net, priceVatRate:rate, expenses:[], cost:700000,
  };
  save("procurement-"+index+".json", {
    ...item, participationScenarios:[emptyScenario(),valid,{...emptyScenario(), hours:10}],
    calculations:[{ id:"calc", sourceId:"saved", sourceModule:"calculator", title:input.name,
      capturedAt:new Date().toISOString(), snapshot:input }],
  });
  const saved = normalizeProcurement(read("procurement-"+index+".json"));
  assert.equal(saved.nmcCurrency,"RUB");
  assert.equal(saved.nmc,1950000.25);
  assert.equal(saved.submissionDeadline,"2030-01-21");
  const direct = createProposal();
  direct.title = item.subject;
  Object.assign(direct.lines[0], { title:item.subject, unitPrice:String(net), priceBasis:"net", tax:{ kind:"vat", rate } });
  const drafts = {
    direct, calculator:proposalFromCalculator(input),
    scenario:proposalFromProcurement(saved,"scenario:valid"),
    snapshot:proposalFromProcurement(saved,"calculation:calc"),
  };
  for (const [label,proposal] of Object.entries(drafts)) {
    proposal.issuer.name="Тестовый исполнитель";
    proposal.recipient.name=item.customer;
    const doc = await buildProposalDocumentPublic(proposal);
    assert.equal(doc.totals.grossMinor,grossMinor);
    assert.equal(doc.totals.vatMinor,vatMinor);
    assert.equal(doc.totals.netMinor,String(Number(grossMinor)-Number(vatMinor)));
    assert.equal(doc.lines[0].priceBasis,"net");
    save(`public-${index}-${label}.json`,doc);
  }
}
