import { describe, expect, it } from "vitest";
import { buildRebidSteps } from "../procurement/domain";
import { BUILTIN_TEMPLATES, createProposal } from "./defaults";
import { defaultTemplateLayout } from "./templateDefinition";
import type { ProposalTemplate } from "./types";
import { prepareRebidOffers } from "./RebidProposalExport";
import { STARTER_APPEARANCES } from "./starterForms";

describe("rebid offers", () => {
  const savedFields = { issuer: "ООО Пример", recipient: "Получатель", subject: "Поставка", validUntil: "2099-01-01" };
  const custom: ProposalTemplate = {
    ...BUILTIN_TEMPLATES[0], id: "my-form", name: "Поставка", version: 3, introduction: "Уважаемые коллеги!",
    deliveryTerms: "Через 10 дней", paymentTerms: "После отгрузки", footer: "Контактное лицо",
    logo: { fileName: "mark.png", mimeType: "image/png", sizeBytes: 123, sha256: "a".repeat(64),
      relativePath: "attachments/commercial-proposals/123/mark.png" },
    form: { version: 1, company: "ООО Пример", layout: defaultTemplateLayout(),
      fields: [{ id: "f-stock", label: "Склад", input: "short", required: true }] },
  };
  it("uses a saved template and transports its logo separately for every step", async () => {
    const seed = createProposal();
    seed.lines[0].description = "Прежний текст";
    seed.recipient.paymentDetails = "Внутренние реквизиты";
    seed.attachments = [{ ...custom.logo!, fileName: "Заметки.txt" }];
    const files = await prepareRebidOffers(seed, savedFields, custom, [{ number: 1, price: 99.01 }, { number: 2, price: 98 }], 22, "docx",
      { version: 1, id: custom.id, values: { "f-stock": "Склад №7" } });
    expect(files.map(({ document }) => document.totals.grossMinor)).toEqual(["9901", "9800"]);
    for (const { document, assets } of files) {
      expect(document).toMatchObject({ schemaVersion: 2, attachments: [], layout: {
        design: { id: "custom", mode: "final", letter: custom.introduction }, footer: custom.footer, logo: { fileName: "mark.png" },
      } });
      expect(assets).toEqual([custom.logo]);
      const body = JSON.stringify(document);
      expect(body).toContain("Склад №7");
      expect(body).toContain("Через 10 дней");
      expect(body).toContain("После отгрузки");
      expect(body).not.toMatch(/Заметки|Прежний текст|Внутренние реквизиты|relativePath|attachments\//u);
    }
  });
  it("requires the fields from the selected form and still accepts saved classic layouts", async () => {
    const seed = createProposal();
    const steps = [{ number: 1, price: 100 }];
    await expect(prepareRebidOffers(seed, savedFields, custom, steps, 0, "pdf")).rejects.toThrow("Склад");
    const classic = { ...BUILTIN_TEMPLATES[1], id: "saved-legacy", paymentTerms: "Аванс" };
    const [file] = await prepareRebidOffers(seed, savedFields, classic, steps, 0, "pdf");
    expect(file.document).toMatchObject({ schemaVersion: 1, layout: { style: "compact" }, terms: { payment: "Аванс" } });
  });
  it.each(["docx", "pdf"] as const)("uses the firm %s renderer with only customer fields and the exact gross prices", async (format) => {
    const seed = createProposal(new Date(2026, 10, 22));
    const template = STARTER_APPEARANCES[0];
    const steps = buildRebidSteps(1_220_000, 1_100_000, 2, 10, "any-price", 22);
    const files = await prepareRebidOffers(seed, { issuer: template.name, recipient: "Тестовый заказчик", subject: "Тестовые услуги", validUntil: seed.validUntil }, template, steps, 22, format);
    expect(files.map((file) => file.step)).toEqual([1, 2]);
    expect(new Set(files.map((file) => file.name)).size).toBe(2);
    for (const [index, file] of files.entries()) {
      expect(file.name).toMatch(new RegExp(`\\.${format}$`));
      expect(file.document).toMatchObject({
        title: "Тестовые услуги", issuer: { name: template.name }, recipient: { name: "Тестовый заказчик" },
        totals: { grossMinor: String(Math.round(steps[index].price * 100)) },
        layout: { design: { id: template.id, mode: "final" } },
      });
      expect(JSON.stringify(file.document)).not.toMatch(/1100000|110000000|НМЦ|себестоимост|headroom|margin|reduction|profit|loss/iu);
    }
  });
});
