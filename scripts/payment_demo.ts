// Input for the isolated UI test and the opt-in Rust example. Never run on application launch.
import { controlExample } from "../src/modules/payments/fixture";
import { normalizeCompanyDirectory, emptyCompany } from "../src/modules/contracts/companies";
import { writeFileSync } from "node:fs";
const file = process.env.SBK_PAYMENT_FIXTURE;
if (!file) throw Error("Укажите новый файл в SBK_PAYMENT_FIXTURE");
const { records, operations } = controlExample();
const data = records[0].payload;
const companies = normalizeCompanyDirectory({
  schemaVersion: 3,
  companies: [
    { ...emptyCompany(records[0].createdAt, data.customerCompanyId), name: data.customer, scope: "external" },
    {
      ...emptyCompany(records[0].createdAt, data.performingLegalEntityId),
      name: data.performingLegalEntity,
      scope: "internal",
    },
  ],
});
const ledger = { revision: 1, operations, audit: [] };
const serialized = JSON.stringify({ records, ledger, companies })
  .replaceAll("demo-income-001", "11111111-1111-4111-8111-111111111111")
  .replaceAll("demo-performer", "22222222-2222-4222-8222-222222222222")
  .replaceAll("demo-customer", "33333333-3333-4333-8333-333333333333");
writeFileSync(file, serialized, { flag: "wx", mode: 0o600 });
