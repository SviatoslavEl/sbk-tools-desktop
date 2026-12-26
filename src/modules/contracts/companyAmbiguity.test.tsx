import { isValidElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CompanyEditor, CompanyNameField, useCompanyDirectory } from "./CompanyDirectory";
import { ConfirmDialog } from "../../components/Dialog";
import { ContractEditor, mapContracts, mergeContractImportUpdate } from "./Contracts";
import { emptyCompany, type CompanyCard } from "./companies";
import { emptyContract, type ContractData } from "./types";
import type { StoredRecord } from "../../lib/storage";

const runtime = vi.hoisted(() => ({ editor: true, values: [] as unknown[], refs: [] as Array<{ current: unknown }>, stateIndex: 0, refIndex: 0,
  displayed: [] as CompanyCard[], records: [] as StoredRecord<ContractData>[], fresh: [] as CompanyCard[], read: vi.fn(), save: vi.fn(), batch: vi.fn(), update: vi.fn() }));
vi.mock("react", async (original) => ({ ...await original<typeof import("react")>(), useEffect: vi.fn(), useId: () => "company-selection",
  useCallback: (fn: unknown) => fn, useMemo: (fn: () => unknown) => fn(),
  useRef: (initial: unknown) => runtime.refs[runtime.refIndex++] ||= { current: initial },
  useState: (initial: unknown) => { const index = runtime.stateIndex++; if (!(index in runtime.values)) runtime.values[index] = typeof initial === "function" ? initial() : initial;
    return [runtime.values[index], (next: unknown) => { runtime.values[index] = typeof next === "function" ? next(runtime.values[index]) : next; }]; },
}));
vi.mock("../../lib/workspaceAccess", () => ({ useWorkspaceAccess: () => ({ editor: runtime.editor, message: "" }) }));
vi.mock("../../lib/networkDiagnostics", async (original) => ({ ...await original<typeof import("../../lib/networkDiagnostics")>(), networkAccessIsPaused: () => false }));
vi.mock("../../hooks/useRecords", async (original) => ({ ...await original<typeof import("../../hooks/useRecords")>(), useUiListSnapshot: () => ({ data: { records: runtime.records, directory: { schemaVersion: 3, companies: runtime.displayed } }, loading: false, refreshing: false, stale: false, error: "", reload: vi.fn() }) }));
vi.mock("../../lib/storage", async (original) => ({ ...await original<typeof import("../../lib/storage")>(),
  readContractWorkspace: runtime.read, listRecords: async () => runtime.records, saveContractWithCompanyDirectoryAtomic: runtime.save,
  importContractsWithCompanyDirectoryAtomic: runtime.batch, updateContractsAndCompanyDirectoryAtomic: runtime.update,
}));

type Props = { children?: ReactNode; value?: string; disabled?: boolean; "aria-label"?: string; onClick?: () => void; onChange?: (event: { target: { value: string } }) => void };
function text(node: ReactNode): string { if (typeof node === "string" || typeof node === "number") return String(node); if (Array.isArray(node)) return node.map(text).join(""); return isValidElement<Props>(node) ? text(node.props.children) : ""; }
function find(node: ReactNode, predicate: (type: unknown, props: Props) => boolean): Props | undefined {
  if (Array.isArray(node)) { for (const child of node) { const found = find(child, predicate); if (found) return found; } }
  else if (isValidElement<Props>(node)) { if (predicate(node.type, node.props)) return node.props; return find(node.props.children, predicate); }
}
const companies = () => [
  { ...emptyCompany("2026-10-14", "company-A"), name: "ООО «Альфа»", inn: "7736046991" },
  { ...emptyCompany("2026-10-14", "company-B"), name: "ООО «Альфа»", inn: "7721632827" },
];
const contract = (): ContractData => ({ ...emptyContract(), performingLegalEntity: "ООО СБК", number: "QA-D17", customer: "ООО Альфа", subject: "Тестовый договор" });
function render<T>(fn: () => T): T { runtime.stateIndex = 0; runtime.refIndex = 0; return fn(); }

describe("company ambiguity in actual controls and persistence boundaries", () => {
  beforeEach(() => { runtime.editor = true; runtime.values = []; runtime.refs = []; runtime.displayed = companies(); runtime.records = []; runtime.fresh = companies();
    runtime.read.mockReset().mockImplementation(async () => ({ records: [], directory: { schemaVersion: 3, companies: runtime.fresh } }));
    runtime.save.mockReset().mockResolvedValue({ id: "saved" }); runtime.batch.mockReset().mockResolvedValue(undefined); runtime.update.mockReset().mockResolvedValue(undefined);
  });

  it("keeps the original editor snapshot after a refresh, including when a card disappears", async () => {
    const company = runtime.displayed[0];
    const onSave = vi.fn();
    const form = () => render(() => CompanyEditor({ company, companies: runtime.displayed, onSave, onClose: vi.fn() }));
    find(form(), (type, props) => type === "input" && props.value === company.name)!.onChange!({ target: { value: "Переименовано" } });
    runtime.displayed = [];
    find(form(), (type, props) => type === "button" && text(props.children) === "Сохранить компанию")!.onClick!();
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ name: "Переименовано" }), undefined, company);
    runtime.fresh = [];
    const directory = render(() => useCompanyDirectory([]));
    await expect(directory.save(onSave.mock.calls[0][0], onSave.mock.calls[0][2])).rejects.toThrow("больше не найдена");
    expect(runtime.update).not.toHaveBeenCalled();
  });

  it("проходит поля карточки, смену типа, обратные даты, ошибку почты и сохранение без потери ввода", async () => {
    const company = emptyCompany();
    const onSave = vi.fn();
    const view = () => render(() => CompanyEditor({ company, companies: [runtime.displayed[0]], onClose: vi.fn(), onSave }));
    const click = (label: string) => find(view(), (type, props) => type === "button" && text(props.children) === label)!.onClick!();
    const set = (label: string, value: string) => {
      const field = find(view(), (kind, props) => kind === "label" && text(props.children).trim().startsWith(label))!;
      find(field.children, type => type === "input" || type === "textarea" || type === "select")!.onChange!({ target: { value } });
    };
    const save = () => click("Сохранить компанию");
    set("Полное название", "  "); save();
    expect(text(view())).toContain("Укажите полное название");
    const name = "АО «Парус & Маяк» " + "Я".repeat(220);
    set("Полное название", name); set("Краткое название", "П & М");
    set("Адрес", "Казань, ул. Тестовая, 1"); set("Контакт", "+0007");
    set("Примечания", "строка 1\nстрока 2");
    for (const type of ["foreign", "", "domestic", "individual", "branch"]) {
      set("Тип регистрации", type);
      expect(find(view(), (kind, props) => kind === "select" && props.value === type)).toBeDefined();
    }
    set("ИНН", "000000000a"); save(); expect(text(view())).toContain("10 или 12 цифр");
    set("ИНН", "0123456789"); set("КПП", "012345678"); set("ОГРН", "0123456789012");
    set("Раздел справочника", "internal"); click("Добавить подписанта");
    save(); expect(text(view())).toContain("Укажите ФИО");
    set("ФИО *", "Тестовый подписант"); set("Должность", "Директор"); set("Номер доверенности", "Д-07");
    set("Дата выдачи", "2028-02-29"); set("Действует до", "2028-02-28");
    save(); expect(text(view())).toContain("раньше даты выдачи");
    set("Действует до", "2028-02-29");
    click("Добавить ЛПР");
    set("Телефон", "+0008"); set("Подразделение", "Отдел QA"); set("E-mail", "bad@@example.test");
    save(); expect(onSave).not.toHaveBeenCalled(); expect(text(view())).toContain("email");
    set("E-mail", "qa@example.test");
    click("Добавить связь");
    for (const type of ["Головная компания", "Дочерняя компания", "Филиал", "Компания группы", "Иная связь"]) {
      find(view(), (_, props) => props["aria-label"] === "Тип связи")!.onChange!({ target: { value: type } });
      expect(find(view(), (_, props) => props["aria-label"] === "Тип связи")!.value).toBe(type);
    }
    find(view(), (_, props) => props["aria-label"] === "Комментарий к связи")!.onChange!({ target: { value: "Проверка" } });
    save();
    await vi.waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    expect(onSave.mock.calls[0][0]).toMatchObject({
      name, shortName: "П & М", legalType: "branch", scope: "internal", address: "Казань, ул. Тестовая, 1",
      contact: "+0007", notes: "строка 1\nстрока 2", inn: "0123456789", kpp: "012345678", ogrn: "0123456789012",
      authorizedSigners: [{ fullName: "Тестовый подписант", issuedAt: "2028-02-29", expiresAt: "2028-02-29", position: "Директор", powerOfAttorneyNumber: "Д-07" }],
      decisionMakers: [{ phone: "+0008", department: "Отдел QA", email: "qa@example.test", isPrimary: true }],
      affiliations: [{ targetCompanyId: "company-A", type: "Иная связь", note: "Проверка" }],
    });
  });

  it("закрывает изменённую карточку через подтверждение, исходные данные остаются прежними", () => {
    const company = runtime.displayed[0];
    const before = structuredClone(company);
    const onSave = vi.fn(), onClose = vi.fn();
    const view = () => render(() => CompanyEditor({ company, companies: runtime.displayed, onClose, onSave }));
    const confirm = () => find(view(), kind => kind === ConfirmDialog) as unknown as Parameters<typeof ConfirmDialog>[0];
    find(view(), (kind, props) => kind === "input" && props.value === company.name)!.onChange!({ target: { value: "Черновик" } });
    find(view(), (_, props) => props["aria-label"] === "Закрыть карточку компании")!.onClick!();
    confirm().onClose();
    expect(onClose).not.toHaveBeenCalled();
    expect(find(view(), (kind, props) => kind === "input" && props.value === "Черновик")).toBeDefined();
    find(view(), (kind, props) => kind === "button" && text(props.children) === "Отмена")!.onClick!();
    confirm().onConfirm();
    expect(onClose).toHaveBeenCalledOnce(); expect(onSave).not.toHaveBeenCalled();
    expect(company).toEqual(before);
  });

  it("rejects concurrent edits, access changes, and archive selection changes without partial writes", async () => {
    const directory = render(() => useCompanyDirectory([]));
    const previous = directory.companies[0];
    runtime.fresh[0].contact = "Изменено в другом окне";
    await expect(directory.save({ ...previous, notes: "Старая форма" }, previous)).rejects.toThrow("в другом сеансе");
    runtime.fresh[0].accessDenied = true;
    await expect(directory.save(previous, previous)).rejects.toThrow("недоступна");
    const ids = directory.companies.map(c => c.id);
    await expect(directory.setCompaniesArchived(ids, true)).rejects.toThrow("Состав");
    await expect(directory.deleteArchivedCompanies(ids, [])).rejects.toThrow("Состав");
    expect(runtime.update).not.toHaveBeenCalled();
  });

  it("blocks write handlers for a viewer before network access", async () => {
    runtime.editor = false;
    const directory = render(() => useCompanyDirectory([]));
    const current = directory.companies[0];
    await expect(directory.save(current, current)).rejects.toThrow("редактору");
    await expect(directory.setCompaniesArchived([current.id], true)).rejects.toThrow("редактор");
    await expect(directory.deleteArchivedCompanies([current.id], [])).rejects.toThrow("редактор");
    expect(runtime.read).not.toHaveBeenCalled();
    expect(runtime.update).not.toHaveBeenCalled();
  });

  it("archives only checked IDs, protects incoming links and restores without changing the relation", async () => {
    const directory = render(() => useCompanyDirectory([]));
    const target = directory.companies[0];
    runtime.fresh[1].affiliations = [{ id: "ref", type: "Филиал", targetCompanyId: target.id, note: "" }];
    await directory.setCompaniesArchived([target.id], true);
    runtime.fresh = runtime.update.mock.calls[0][1].companies;
    expect(runtime.fresh.map(c => c.archived)).toEqual([true, false]);
    await expect(directory.deleteArchivedCompanies([target.id], [])).rejects.toThrow("ссылается другая компания");
    expect(runtime.update).toHaveBeenCalledOnce();
    await directory.setCompaniesArchived([target.id], false);
    expect(runtime.update.mock.calls[1][1].companies).toMatchObject([{ archived: false }, { archived: false, affiliations: [{ targetCompanyId: target.id }] }]);
  });

  it("restores a historical name while keeping current permissions and hidden registration", async () => {
    const current = { ...companies()[0], restrictedFields: ["inn"], exportForbidden: true };
    runtime.fresh = runtime.displayed = [current];
    const directory = render(() => useCompanyDirectory([]));
    const old = { ...companies()[0], name: "Первое имя", inn: "0123456789" };
    await directory.save(old, current, [], { restoring: true });
    expect(runtime.update).toHaveBeenCalledWith([], expect.objectContaining({ companies: [expect.objectContaining({
      name: old.name, inn: current.inn, restrictedFields: ["inn"], exportForbidden: true,
      nameHistory: [expect.objectContaining({ name: current.name })],
    })] }), expect.objectContaining({ restoreCompanyId: current.id }));
  });

  it.each([false, true])("shows an unselected placeholder, both INNs/IDs and preserves text until an explicit selection (reverse=%s)", (reverse) => {
    const entries = reverse ? companies().reverse() : companies(); const onChange = vi.fn();
    const tree = render(() => CompanyNameField({ label: "Заказчик", value: "ООО Альфа", companyId: "", companies: entries, role: "counterparty", onChange }));
    const select = find(tree, (type) => type === "select")!;
    expect(select.value).toBe(""); expect(text(tree)).toContain("несколько юридических лиц");
    expect(text(tree)).toContain("7736046991"); expect(text(tree)).toContain("7721632827");
    expect(text(tree)).toContain("company-A"); expect(text(tree)).toContain("company-B"); expect(onChange).not.toHaveBeenCalled();
    select.onChange!({ target: { value: "company-B" } }); expect(onChange).toHaveBeenCalledExactlyOnceWith("ООО «Альфа»", "company-B");
  });

  it("отличает филиалы по КПП в договоре и связях, скрытые реквизиты остаются закрытыми", () => {
    const make = (id: string, kpp: string) => ({...companies()[0], id, kpp});
    const entries = [make("A","772501001"), make("B","772501002"),
      {...make("C","772501003"), restrictedFields:["kpp"]}, {...make("D","772501004"),accessDenied:true}];
    const onChange = vi.fn();
    const tree = render(() => CompanyNameField({label:"Заказчик",value:"ООО Альфа", companyId:"",
      companies:entries,role:"counterparty", onChange }));
    const current = {...emptyCompany(), name:"Связанная", affiliations:[
      {id:"r",type:"Филиал" as const,targetCompanyId:"B",note:""},
    ]};
    runtime.values = [];
    const form = render(() => CompanyEditor({company:current, companies:[current,...entries], onSave:vi.fn(), onClose:vi.fn()}));
    for (const select of [find(tree,t=>t==="select"),find(form,(t,p)=>t==="select" && p["aria-label"]==="Связанная компания")]) {
      const options = text(select?.children);
      expect(options).toContain("ИНН 7736046991 · КПП 772501001 · ID A");
      expect(options).toContain("ИНН 7736046991 · КПП 772501002 · ID B");
      expect(options).toContain("ID C");
      expect(options).not.toMatch(/772501003|772501004|ID D/);
    }
    find(tree,t=>t==="select")!.onChange!({target:{value:"B"}});
    expect(onChange).toHaveBeenCalledExactlyOnceWith("ООО «Альфа»","B");
  });

  it("shows the actual ID even when the same-name card comes first", () => {
    const tree = render(() => CompanyNameField({ label: "Заказчик", value: "ООО Альфа", companyId: "company-B", companies: companies(), role: "counterparty", onChange: vi.fn() }));
    expect(find(tree, (type) => type === "select")!.value).toBe("company-B"); expect(text(tree)).not.toContain("До выбора договор нельзя сохранить");
  });

  it("blocks the actual editor save handler until a specific company has been chosen", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const editor = () => render(() => ContractEditor({ initialValue: contract(), companies: companies(), onSave, onClose: vi.fn() }));
    const save = () => find(editor(), (type, props) => type === "button" && text(props.children) === "Сохранить договор")!;
    expect(save().disabled).toBe(true); save().onClick!(); expect(onSave).not.toHaveBeenCalled();
    const field = find(editor(), (type, props) => type === CompanyNameField && props.value === "ООО Альфа") as unknown as { onChange: (name: string, id: string) => void };
    field.onChange("ООО «Альфа»", "company-B"); expect(save().disabled).toBe(false); save().onClick!();
    await vi.waitFor(() => expect(onSave).toHaveBeenCalledOnce()); expect(onSave.mock.calls[0][0].customerCompanyId).toBe("company-B");
  });

  it.each(["single", "batch", "update"] as const)("rechecks the fresh directory before any %s write", async (mode) => {
    runtime.displayed = [companies()[0]];
    const directory = render(() => useCompanyDirectory([])); const item = contract();
    const operation = mode === "single" ? directory.persistContractThenDirectory(item) : mode === "batch" ? directory.persistContractsThenDirectory([item]) : directory.persistContractUpdatesThenDirectory([{ id: "existing", payload: item }]);
    await expect(operation).rejects.toThrow(/несколько юридических лиц/);
    expect(runtime.read).toHaveBeenCalledOnce(); expect(runtime.save).not.toHaveBeenCalled(); expect(runtime.batch).not.toHaveBeenCalled(); expect(runtime.update).not.toHaveBeenCalled();
  });

  it.each(["removed", "duplicate", "changed", "replaced", "unchanged"])("сверяет договор с актуальным реестром перед записью: %s", async (change) => {
    const source = { ...contract(), customerCompanyId: "company-A" };
    const row = { id: "original", title: "QA", payload: source, archived: false, createdAt: "2026-10-10", updatedAt: "2026-10-15" };
    const other = { ...row, id: "replacement" };
    const records = change === "removed" ? [] : change === "duplicate" ? [row, other] : change === "replaced" ? [other]
      : change === "changed" ? [{ ...row, updatedAt: "2026-10-16" }] : [row];
    runtime.read.mockResolvedValue({ records, directory: { schemaVersion: 3, companies: runtime.fresh } });
    const directory = render(() => useCompanyDirectory([]));
    const update = directory.persistContractUpdatesThenDirectory([{
      id: row.id, payload: { ...source, notes: "Обновление" }, preview: { source, updatedAt: row.updatedAt },
    }]);
    if (change === "unchanged") {
      await expect(update).resolves.toBe(1);
      expect(runtime.update).toHaveBeenCalledOnce();
      expect(runtime.update.mock.calls[0][0]).toMatchObject([{ id: row.id, payload: { notes: "Обновление" } }]);
      expect(runtime.update.mock.calls[0][0][0]).not.toHaveProperty("preview");
    } else {
      await expect(update).rejects.toThrow(change === "removed" ? /Договор не найден/ : change === "duplicate" ? /несколько договоров/ : /договор изменился/);
      expect(runtime.update).not.toHaveBeenCalled();
    }
    expect(runtime.read).toHaveBeenCalledOnce();
  });

  it.each(["исчез", "сменил название", "сменил КПП"])("не подменяет выбранный филиал при записи, если он %s", async change => {
    const main = { ...companies()[0], kpp: "772501002" };
    const branch = { ...main, id: "branch", legalType: "branch" as const, kpp: "772501003" };
    runtime.displayed = [main, branch];
    runtime.fresh = change === "исчез" ? [main] : [main, change === "сменил название"
      ? { ...branch, name: "Другая компания" } : { ...branch, kpp: "772501004" }];
    const directory = render(() => useCompanyDirectory([]));
    const payload = { ...contract(), customerCompanyId: branch.id };
    await expect(directory.persistContractsThenDirectory([payload])).rejects.toThrow("изменилась или недоступна");
    await expect(directory.persistContractUpdatesThenDirectory([{ id: "D", payload }])).rejects.toThrow("изменилась или недоступна");
    runtime.displayed = runtime.fresh;
    const refreshed = render(() => useCompanyDirectory([]));
    await expect(refreshed.persistContractsThenDirectory([payload], directory.companies)).rejects.toThrow("изменилась или недоступна");
    expect(runtime.batch).not.toHaveBeenCalled();
    expect(runtime.update).not.toHaveBeenCalled();
  });

  it("обнаруживает договор, добавленный в другом сеансе между проверкой и записью", async () => {
    const payload = { ...contract(), customer: "Учебный клиент", number: "Д-7" };
    const row = { id: "new", title: "QA", payload, archived: false, createdAt: "", updatedAt: "" };
    runtime.read.mockResolvedValue({ records: [row], directory: { schemaVersion: 3, companies: [] } });
    const directory = render(() => useCompanyDirectory([]));
    await expect(directory.persistContractsThenDirectory([{ ...payload, number: "д-7" }])).rejects.toThrow("уже есть в реестре");
    expect(runtime.batch).not.toHaveBeenCalled();
    expect(runtime.update).not.toHaveBeenCalled();
  });

  it("не записывает миграцию старых договоров перед добавлением при отказе основной записи", async () => {
    const payload = { ...contract(), customer: "Учебный клиент", number: "Д-7" };
    const row = { id: "legacy", title: "QA", payload, archived: false, createdAt: "", updatedAt: "старое значение" };
    const original = structuredClone(row);
    runtime.read.mockResolvedValue({ records: [row], directory: { schemaVersion: 3, companies: [] } });
    runtime.batch.mockRejectedValueOnce(new Error("Отказ записи"));
    runtime.save.mockRejectedValueOnce(new Error("Отказ записи"));
    const directory = render(() => useCompanyDirectory([]));
    await expect(directory.persistContractsThenDirectory([{ ...payload, number: "Д-8" }])).rejects.toThrow("Отказ записи");
    await expect(directory.persistContractThenDirectory({ ...payload, number: "Д-9" })).rejects.toThrow("Отказ записи");
    expect(runtime.batch).toHaveBeenCalledOnce();
    expect(runtime.save).toHaveBeenCalledOnce();
    expect(runtime.update).not.toHaveBeenCalled();
    expect(row).toEqual(original);
  });

  it("persists a chosen ID without guessing from the duplicate name", async () => {
    const directory = render(() => useCompanyDirectory([])); await directory.persistContractThenDirectory({ ...contract(), customerCompanyId: "company-B" });
    expect(runtime.save).toHaveBeenCalledOnce(); expect(runtime.save.mock.calls[0][1].customerCompanyId).toBe("company-B");
    expect(runtime.save.mock.calls[0][2].companies.filter((company: CompanyCard) => company.name === "ООО «Альфа»")).toHaveLength(2);
  });

  it("does not invent a linked company in the read model of an ambiguous legacy contract", () => {
    const payload = { ...contract(), performingLegalEntity: "ООО Альфа" };
    runtime.records = [{ id: "legacy", title: "QA", payload, archived: false, createdAt: "", updatedAt: "" }];
    const original = structuredClone(runtime.records);
    const directory = render(() => useCompanyDirectory([]));
    expect(directory.companies.filter((entry) => entry.name === "ООО «Альфа»")).toHaveLength(2);
    expect(directory.companies.every((entry) => entry.scope === "external")).toBe(true);
    expect(runtime.records).toEqual(original); expect(payload.customerCompanyId).toBe(""); expect(payload.performingLegalEntityId).toBe("");
    expect(runtime.save).not.toHaveBeenCalled(); expect(runtime.batch).not.toHaveBeenCalled(); expect(runtime.update).not.toHaveBeenCalled(); expect(runtime.read).not.toHaveBeenCalled();
  });

  it("retains the explicitly chosen template ID only for otherwise empty performer rows", () => {
    const mapping = { performingLegalEntity: 0, number: 1 } as Parameters<typeof mapContracts>[1];
    const rows = mapContracts([["", "QA-1"], ["ООО Альфа", "QA-2"]], mapping, "ООО Альфа", "company-B");
    expect(rows[0]).toMatchObject({ performingLegalEntity: "ООО Альфа", performingLegalEntityId: "company-B" });
    expect(rows[1].performingLegalEntityId).toBe("");
    const previous = { ...contract(), customerCompanyId: "company-A" };
    expect(mergeContractImportUpdate(previous, { ...previous, customerCompanyId: "company-B" }, { customer: 0 } as Parameters<typeof mapContracts>[1]).customerCompanyId).toBe("company-B");
    expect(mergeContractImportUpdate(previous, { ...previous, customer: "Новая компания", customerCompanyId: "" }, { customer: 0 } as Parameters<typeof mapContracts>[1]).customerCompanyId).toBe("");
    expect(mergeContractImportUpdate(previous, { ...previous, customerCompanyId: "" }, { customer: 0 } as Parameters<typeof mapContracts>[1]).customerCompanyId).toBe("company-A");
  });
});
