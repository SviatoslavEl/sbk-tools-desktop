import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { CompanyNameField } from "./CompanyDirectory";
import { CompanyReadCard, ContractReadCard } from "./RegistryReadCard";
import { StaffReadCard } from "../staff/StaffReadCard";
import { emptyCompany } from "./companies";
import { emptyContract, emptyContractDocument, type ContractData } from "./types";
import { emptyStaff, emptyStaffDocument } from "../staff/types";
import { normalizeRegistryColumns } from "./RegistryTableView";
import { WorkspaceAccessProvider } from "../../lib/workspaceAccess";

const record = <T,>(payload: T) => ({ id: "read-card", payload, title: "QA", createdAt: "2026-09-17", updatedAt: "2026-09-17", archived: false });
describe("read-only registry information remains accessible", () => {
  it.each([
    ["", "валюта не указана", true],
    ["BYN", "BYN", true],
    ["RUB", "₽", false],
  ] as const)("separates the price, currency %s and payment action in the viewer", (currency, label, showEquivalent) => {
    const item = { ...emptyContract(), currency, amount: 800_000, adjustedAmount: 654_321.87 };
    const html = renderToStaticMarkup(
      <WorkspaceAccessProvider editor={false} message="Просмотр">
        <ContractReadCard record={record(item)} onClose={vi.fn()} onPayments={vi.fn()} />
      </WorkspaceAccessProvider>,
    );
    const summary = html.split('class="contract-read-summary">')[1]?.split('<details')[0] ?? "";
    expect(summary).toContain(">Действующая цена</");
    expect(summary).toContain('class="registry-money">654\u202f321,87</span>');
    expect(summary).toContain('class="contract-price-currency">' + label + "</span>");
    expect(summary.includes("Эквивалент не подтверждён")).toBe(showEquivalent);
    expect(summary).toMatch(/<button[^>]*(?<!disabled)>Этапы и оплаты<\/button>/);
    expect(html).not.toContain("Сохранить договор");
  });
  it("formats only the three amounts with kopecks, preserving the stored contract and identifiers", () => {
    const item = Object.freeze({ ...emptyContract(), number: "00123456789", contactPhone: "79991234567", amount: 1234567.89, ourShareAmount: 123456.7, paidAmount: 0 });
    const html = renderToStaticMarkup(<ContractReadCard record={record(item)} onClose={vi.fn()} />);
    expect(html).toContain("<dt>Сумма, ₽</dt><dd>1\u202f234\u202f567,89</dd>");
    expect(html).toContain("<dt>Стоимость нашей части, ₽</dt><dd>123\u202f456,70</dd>");
    expect(html).toContain("<dt>Оплачено, ₽</dt><dd>0,00</dd>");
    expect(html).toContain("<dt>Номер</dt><dd>00123456789</dd>");
    expect(html).toContain("<dt>Телефон</dt><dd>79991234567</dd>");
  });
  it.each([
    ["1 234\u00a0567,89 ₽", "1\u202f234\u202f567,89"],
    ["1\u202f234.5 руб.", "1\u202f234,50"],
    ["9007199254740993.02", "9\u202f007\u202f199\u202f254\u202f740\u202f993,02"],
    ["−12 000", "-12\u202f000,00"],
    ["12 34,56", "12 34,56"],
    ["по согласованию", "по согласованию"],
    ["", "—"],
  ])("keeps legacy amount %s readable without rewriting it", (amount, expected) => {
    const legacy = { ...emptyContract(), amount } as unknown as ContractData;
    const html = renderToStaticMarkup(<ContractReadCard record={record(legacy)} onClose={vi.fn()} />);
    expect(html).toContain(`<dt>Сумма, ₽</dt><dd>${expected}</dd>`);
    expect(legacy.amount).toBe(amount);
  });
  it("renders complete contract details and enabled attachment opening without edit/save controls", () => {
    const item = { ...emptyContract(), number: "СЕКРЕТ-1", subject: "Полный предмет", contactEmail: "test@example.com", documents: [{ ...emptyContractDocument(), name: "Договор", relativePath: "attachments/test.pdf", fileName: "test.pdf" }] };
    const html = renderToStaticMarkup(<WorkspaceAccessProvider editor={false} message="Просмотр"><ContractReadCard record={record(item)} onClose={vi.fn()} /></WorkspaceAccessProvider>);
    expect(html).toContain("Полный предмет"); expect(html).toContain("test@example.com"); expect(html).toContain("Запрещено раскрывать информацию");
    expect(html).toMatch(/<button[^>]*(?<!disabled)>Открыть test.pdf<\/button>/);
    expect(html).not.toContain("Сохранить договор"); expect(html).not.toContain("<input"); expect(html).toContain("История");
  });
  it("renders staff documents, contact and missing-file state, not procurement readiness", () => {
    const item = { ...emptyStaff(), fullName: "Тестовая карточка", email: "staff@example.com", documents: [{ ...emptyStaffDocument("education"), name: "Диплом", issuer: "Тестовый университет" }] };
    const html = renderToStaticMarkup(<StaffReadCard record={record(item)} onClose={vi.fn()} />);
    expect(html).toContain("staff@example.com"); expect(html).toContain("Тестовый университет"); expect(html).toContain("Файл не приложен");
    expect(html).toContain("Это не проверка соответствия конкретной закупке"); expect(html).not.toContain("Сохранить карточку");
  });
  it("allows opening a power of attorney in the read-only company card", () => {
    const company = { ...emptyCompany(), name: "Компания", authorizedSigners: [{ id: "signer", fullName: "Доверенное лицо", position: "Директор", powerOfAttorneyNumber: "D-1", issuedAt: "", expiresAt: "", notes: "", document: { relativePath: "attachments/poa.pdf", fileName: "poa.pdf" } }] };
    const html = renderToStaticMarkup(<CompanyReadCard company={company} companies={[company]} onClose={vi.fn()} />);
    expect(html).toContain("Доверенное лицо"); expect(html).toContain("Открыть poa.pdf"); expect(html).not.toContain("<fieldset"); expect(html).not.toContain("Сохранить компанию");
  });
  it("does not offer archived companies for new links but retains the current archived link", () => {
    const active = { ...emptyCompany("2026-09-17", "active"), name: "Активная компания" };
    const archived = { ...emptyCompany("2026-09-17", "archived"), name: "Архивная компания", archived: true };
    const field = (companyId: string) => renderToStaticMarkup(<CompanyNameField label="Заказчик" value={companyId ? archived.name : ""} companyId={companyId} companies={[active, archived]} role="counterparty" onChange={vi.fn()} />);
    expect(field("")).not.toContain("Архивная компания"); expect(field("archived")).toContain("Архивная компания (в архиве — текущая связь)");
  });
  it("validates local column preferences and always retains record identification", () => {
    const columns = [{ key: "name", label: "Название", compact: true }, { key: "notes", label: "Примечания", compact: false }, { key: "status", label: "Статус", compact: true }];
    expect(normalizeRegistryColumns(null, columns)).toEqual(["name", "status"]);
    expect(normalizeRegistryColumns(["notes", "unknown", "notes"], columns)).toEqual(["name", "notes"]);
    expect(normalizeRegistryColumns([], columns)).toEqual(["name"]);
  });
});
