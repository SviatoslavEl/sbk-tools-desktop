import { isValidElement, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { StaffEditor } from "./Staff";
import { StaffReadCard } from "./StaffReadCard";
import { StaffOptionalDateField } from "./StaffOptionalDateField";
import { staffRequirements, urgentDocument } from "./requirements";
import { saveRecord, listRecords, type StoredRecord } from "../../lib/storage";
import { certificateRows } from "./team";
import { buildTaskQueue } from "../dashboard/tasks";
import { staffSearchText, staffDocumentsValid } from "./selection";
import { emptyOrganizationalAssignment, emptyStaff, emptyStaffDocument, staffAssignments, type StaffData } from "./types";

const hooks = vi.hoisted(() => ({ index: 0, values: [] as unknown[], editor: true, pick: vi.fn(), copy: vi.fn(), open: vi.fn() }));
vi.mock("../../lib/files", async original => ({...await original<typeof import("../../lib/files")>(), chooseOpenPath: hooks.pick}));
vi.mock("../../lib/storage", async original => ({...await original<typeof import("../../lib/storage")>(), copyAttachment: hooks.copy}));
vi.mock("../../lib/networkDiagnostics", async original => ({...await original<typeof import("../../lib/networkDiagnostics")>(), openDocumentPath: hooks.open}));
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useEffect: vi.fn(), useId: () => "certificate-hint", useRef: (value: unknown) => hooks.values[hooks.index++] ??= { current: value }, useCallback: (callback: unknown) => callback,
  useState: (initial: unknown) => {
    const index = hooks.index++;
    if (!(index in hooks.values)) hooks.values[index] = typeof initial === "function" ? initial() : initial;
    return [hooks.values[index], (next: unknown) => { hooks.values[index] = typeof next === "function" ? next(hooks.values[index]) : next; }];
  },
}));
vi.mock("../../lib/workspaceAccess", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../lib/workspaceAccess")>(),
  useWorkspaceAccess: () => ({ editor: hooks.editor, message: "" }),
}));
type Props = { children?: ReactNode; value?: unknown; label?: string; documents?: StaffData["documents"]; assignments?: StaffData["organizationalAssignments"]; onClick?: () => void | Promise<void>; onChange?: (event: { target: { value: string } }) => void; "aria-label"?: string };
const text = (node: ReactNode): string => typeof node === "string" || typeof node === "number" ? String(node) : Array.isArray(node) ? node.map(text).join("") : isValidElement<Props>(node) ? text(node.props.children) : "";
function find(node: ReactNode, predicate: (element: ReactElement<Props>) => boolean): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap((child) => find(child, predicate));
  return isValidElement<Props>(node) ? [...(predicate(node) ? [node] : []), ...find(node.props.children, predicate)] : [];
}
const button = (node: ReactNode, title: string) => find(node, (element) => element.type === "button" && text(element.props.children) === title)[0].props;
const dateFields = (node: ReactNode, label: string) => find(node, (element) => element.type === StaffOptionalDateField && element.props.label === label) as unknown as ReactElement<ComponentProps<typeof StaffOptionalDateField>>[];
function staff(documents: StaffData["documents"] = []): StaffData {
  return { ...emptyStaff(), fullName: "Иванов Иван QA", documents, organizationalAssignments: [{ ...emptyOrganizationalAssignment(), legalEntity: "Компания QA", department: "ИТ", position: "Инженер QA" }] };
}
function editor(initialValue: StaffData, record?: StoredRecord<StaffData>) {
  const onSave = vi.fn().mockResolvedValue(undefined);
  const render = () => { hooks.index = 0; return StaffEditor({ initialValue, record, onSave, onClose: vi.fn() }); };
  const list = (property: "documents" | "assignments") => {
    const element = find(render(), (node) => Array.isArray(node.props[property]))[0];
    return (element.type as (props: Props) => ReactNode)(element.props);
  };
  return { render, list, onSave, tab: (title: string) => button(render(), title).onClick!(), save: () => button(render(), "Сохранить карточку").onClick!() };
}
describe("certificate register metadata in ordinary staff cards", () => {
  beforeEach(() => { hooks.index = 0; hooks.values = []; hooks.editor = true; });

  it("edits exam date and historical register status without changing issue/expiry dates or unlimited", async () => {
    const document = { ...emptyStaffDocument(), name: "Сертификат QA", seriesNumber: "QA-12", issuedDate: "2030-01-10", expiresDate: "2032-01-10" };
    delete document.examDate; delete document.reportedValidity;
    const initial = staff([document]), form = editor(initial); form.tab("Сертификаты");
    const control = (label: string) => find(form.list("documents"), (node) => node.props["aria-label"] === label)[0].props;
    expect(dateFields(form.list("documents"), "Дата экзамена")[0].props.value).toBe(""); expect(control("Статус в исходном реестре").value).toBe("");
    dateFields(form.list("documents"), "Дата экзамена")[0].props.onChange("2029-12-15");
    control("Статус в исходном реестре").onChange!({ target: { value: "Нет" } });
    await form.save();
    expect(form.onSave).toHaveBeenCalledOnce();
    expect(form.onSave.mock.calls[0][0].documents[0]).toMatchObject({ ...document, examDate: "2029-12-15", reportedValidity: "Нет", unlimited: false });
    expect(initial.documents[0]).not.toHaveProperty("examDate"); expect(initial.documents[0]).not.toHaveProperty("reportedValidity");
    expect(text(form.list("documents"))).toContain("не подтверждение действия сегодня");
  });

  it("does not merge equal certificate names with different registry numbers or treat Да as unlimited", async () => {
    const first = { ...emptyStaffDocument(), name: "Сертификат QA", seriesNumber: "QA-1", reportedValidity: "Да" as const };
    const second = { ...emptyStaffDocument(), name: "Сертификат QA", seriesNumber: "QA-2", reportedValidity: "Нет" as const };
    const form = editor(staff([first, second])); form.tab("Сертификаты");
    dateFields(form.list("documents"), "Дата экзамена")[0].props.onChange("2031-04-02");
    await form.save();
    expect(form.onSave.mock.calls[0][0].documents).toEqual([{ ...first, examDate: "2031-04-02" }, second]);
    expect(form.onSave.mock.calls[0][0].documents.every((document: { unlimited: boolean; expiresDate: string }) => !document.unlimited && document.expiresDate === "")).toBe(true);
  });

  it("shows the exam and historical status separately in the read card", () => {
    const payload = staff([{ ...emptyStaffDocument(), name: "Сертификат QA", seriesNumber: "QA-77", examDate: "2031-04-02", reportedValidity: "Да" }]);
    const html = renderToStaticMarkup(<StaffReadCard record={{ id: "qa", title: payload.fullName, payload, archived: false, createdAt: "2031-01-01", updatedAt: "2031-01-01" }} onClose={() => {}} />);
    expect(html).toContain("Дата экзамена"); expect(html).toContain("2031-04-02"); expect(html).toContain("Статус в исходном реестре (не на сегодня)");
    expect(html).toContain("QA-77"); expect(html).not.toContain("Бессрочно");
  });

  it("leaves all three optional dates empty when saving a document without entering dates", async () => {
    const document = { ...emptyStaffDocument(), name: "Сертификат без дат QA" };
    const initial = staff([document]), form = editor(initial); form.tab("Сертификаты");
    for (const label of ["Дата выдачи", "Дата экзамена", "Срок действия"]) {
      const [field] = dateFields(form.list("documents"), label);
      expect(field.props.value).toBe(""); expect(field.props.disabled).toBe(false);
    }
    await form.save();
    expect(form.onSave.mock.calls[0][0].documents[0]).toEqual(document);
    expect(initial.documents[0]).toEqual(document);
  });

  it("updates and clears each document date independently through its controlled component callback", async () => {
    const document = { ...emptyStaffDocument(), name: "Три даты QA", issuedDate: "2030-01-10", examDate: "2029-12-15", expiresDate: "2032-01-10" };
    const form = editor(staff([document])); form.tab("Сертификаты");
    dateFields(form.list("documents"), "Дата выдачи")[0].props.onChange("");
    dateFields(form.list("documents"), "Дата экзамена")[0].props.onChange("2030-02-02");
    dateFields(form.list("documents"), "Срок действия")[0].props.onChange("");
    await form.save();
    expect(form.onSave.mock.calls[0][0].documents[0]).toMatchObject({ issuedDate: "", examDate: "2030-02-02", expiresDate: "", unlimited: false });
    expect(document).toMatchObject({ issuedDate: "2030-01-10", examDate: "2029-12-15", expiresDate: "2032-01-10" });
  });

  it("disables expiry for an unlimited document and all date controls after editor access ends", async () => {
    const form = editor(staff([{ ...emptyStaffDocument(), name: "Бессрочный QA", unlimited: true }])); form.tab("Сертификаты");
    expect(dateFields(form.list("documents"), "Срок действия")[0].props.disabled).toBe(true);
    expect(dateFields(form.list("documents"), "Дата выдачи")[0].props.disabled).toBe(false);
    hooks.editor = false;
    for (const label of ["Дата выдачи", "Дата экзамена", "Срок действия"]) expect(dateFields(form.list("documents"), label)[0].props.disabled).toBe(true);
    await form.save(); expect(form.onSave).not.toHaveBeenCalled();
  });

  it("keeps manual defaults but refuses to save an AI draft with an unknown employment basis until explicitly chosen", async () => {
    expect(emptyStaff().basis).toBe("Трудовой договор"); expect(emptyOrganizationalAssignment().engagementType).toBe("Трудовой договор");
    const initial = staff(); initial.basis = "Не указано"; initial.organizationalAssignments[0].engagementType = "Не указано";
    expect(staffAssignments(initial)[0].engagementType).toBe("Не указано"); expect(staffRequirements(initial).missing).toContain("Основание сотрудничества");
    const form = editor(initial); await form.save();
    expect(form.onSave).not.toHaveBeenCalled(); expect(text(form.render())).toContain("Выберите подтверждённое основание сотрудничества");
    const label = find(form.list("assignments"), (node) => node.type === "label" && text(node.props.children).startsWith("Основание"))[0];
    find(label, (node) => node.type === "select")[0].props.onChange!({ target: { value: "ГПХ" } });
    await form.save(); expect(form.onSave).toHaveBeenCalledOnce(); expect(form.onSave.mock.calls[0][0].basis).toBe("ГПХ");
    expect(initial.basis).toBe("Не указано");
  });

  it("отклоняет обратные периоды работы, сохраняя поля для исправления", async () => {
    const initial = staff();
    Object.assign(initial.organizationalAssignments[0], {startDate:"2028-03-01",endDate:"2028-02-29"});
    const form = editor(initial);
    await form.save();
    expect(form.onSave).not.toHaveBeenCalled();
    expect(text(form.render())).toContain("Проверьте даты назначения");
    const end = find(form.list("assignments"), node => node.type === "input" && node.props.value === "2028-02-29")[0];
    end.props.onChange!({ target: { value: "2028-03-01" } });
    await form.save();
    expect(form.onSave).toHaveBeenCalledOnce();
  });

  it("отклоняет обратный период доступности", async () => {
    const form = editor({...staff(), availableFrom:"2028-03-01", availableTo:"2028-02-29"});
    await form.save();
    expect(form.onSave).not.toHaveBeenCalled();
    expect(text(form.render())).toContain("Проверьте период доступности");
  });

  it("не даёт сохранить срок действия раньше даты выдачи, допускает исправление", async () => {
    const form = editor(staff([{...emptyStaffDocument(),name:"Документ",issuedDate:"2028-03-01",expiresDate:"2028-02-29"}]));
    await form.save();
    expect(form.onSave).not.toHaveBeenCalled();
    expect(text(form.render())).toContain("Проверьте даты документа");
    dateFields(form.list("documents"), "Срок действия")[0].props.onChange("2028-03-01");
    await form.save();
    expect(form.onSave).toHaveBeenCalledOnce();
  });

  it("после смены категории на «Другое» документ можно изменить в разделе «Все файлы»", async () => {
    const initial = staff([{...emptyStaffDocument(),name:"Пример"}]);
    const form = editor(initial);
    form.tab("Сертификаты");
    const selector = (list: ReactNode) => find(list, node => node.props["aria-label"] === "Категория документа")[0].props;
    selector(form.list("documents")).onChange!({target:{value:"other"}});
    form.tab("Все файлы");
    expect(selector(form.list("documents")).value).toBe("other");
    selector(form.list("documents")).onChange!({target:{value:"education"}});
    await form.save();
    expect(form.onSave.mock.calls[0][0].documents).toEqual([{...initial.documents[0],category:"education"}]);
  });
});

describe("Карточка, сертификат, вложение и контроль срока", () => {
  const attachment = { fileName:"файл № 1.pdf", relativePath:"attachments/staff/qa/first.pdf", sha256:"a".repeat(64), sizeBytes:420, mimeType:"application/pdf" };
  beforeEach(() => {
    hooks.index = 0; hooks.values = []; hooks.editor = true;
    hooks.pick.mockReset().mockResolvedValue("/qa/файл № 1.pdf");
    hooks.copy.mockReset().mockResolvedValue(attachment);
    hooks.open.mockReset().mockResolvedValue(undefined);
    vi.stubGlobal("window", {});
    const storage = new Map<string,string>();
    vi.stubGlobal("localStorage", {
      getItem: (key:string) => storage.get(key) ?? null,
      setItem: (key:string, value:string) => storage.set(key,value),
    });
  });
  const doc = () => ({ ...emptyStaffDocument(), name:"CISSP", issuer:"ISC2", expiresDate:"2028-02-29", seriesNumber:"QA-1" });
  it("сохраняет историю, убирает старый срок из поиска, отбора, срочных задач и заново читает продление", async () => {
    const initial = staff([doc()]);
    const form = editor(initial);
    form.tab("Сертификаты");
    button(form.list("documents"),"Добавить файл").onClick!();
    await vi.waitFor(() => expect(text(form.list("documents"))).toContain(attachment.fileName));
    await form.save();
    const [payload, id] = form.onSave.mock.calls[0];
    expect(hooks.copy).toHaveBeenCalledExactlyOnceWith("/qa/файл № 1.pdf","staff",id);
    await saveRecord("staff",payload.fullName,payload,id);
    const [saved] = await listRecords<StaffData>("staff");
    expect(saved.payload.documents[0]).toMatchObject(attachment);
    const now = new Date("2028-02-28T12:00:00");
    expect(urgentDocument(saved.payload.documents,60,now)?.document.id).toBe(initial.documents[0].id);
    expect(buildTaskQueue([],[],[saved],now)).toHaveLength(1);
    hooks.values = [];
    const renew = editor(saved.payload,saved);
    renew.tab("Сертификаты");
    dateFields(renew.list("documents"), "Срок действия")[0].props.onChange("2030-10-25");
    await renew.save();
    const [changed, storedId] = renew.onSave.mock.calls[0];
    expect(storedId).toBe(id);
    await saveRecord("staff",changed.fullName,changed,storedId,saved.updatedAt);
    const [updated] = await listRecords<StaffData>("staff");
    const docs = updated.payload.documents;
    expect(docs).toHaveLength(2);
    expect(docs[0]).toEqual(saved.payload.documents[0]);
    expect(docs[1]).toMatchObject({renewalOf:docs[0].id,expiresDate:"2030-10-25",disclosureBlocked:true});
    expect(docs[1].relativePath).toBeUndefined();
    expect(certificateRows([updated],"CISSP","","2028-02-28").map(r=>r.document.expiresDate)).toEqual(["2030-10-25"]);
    expect(staffSearchText(updated.payload)).not.toContain("2028-02-29");
    expect(staffSearchText(updated.payload)).toContain("2030-10-25");
    expect(staffDocumentsValid(updated.payload,"2028-03-01")).toBe(true);
    expect(urgentDocument(docs,60,now)).toBeNull();
    expect(buildTaskQueue([],[],[updated],now)).toEqual([]);
  });
  it("не дублирует выбор файла при двойном нажатии и не сохраняет недокопированный файл", async () => {
    let finish!: (value:typeof attachment) => void;
    hooks.copy.mockImplementationOnce(() => new Promise(resolve => {finish = resolve;}));
    const form = editor(staff([doc()]));
    form.tab("Сертификаты");
    const add = button(form.list("documents"),"Добавить файл");
    add.onClick!(); add.onClick!();
    await vi.waitFor(() => expect(hooks.copy).toHaveBeenCalled());
    await form.save();
    expect(form.onSave).not.toHaveBeenCalled();
    expect(hooks.pick).toHaveBeenCalledOnce();
    expect(hooks.copy).toHaveBeenCalledOnce();
    finish(attachment);
    await vi.waitFor(() => expect(text(form.list("documents"))).toContain(attachment.fileName));
    await form.save();
    expect(form.onSave.mock.calls[0][0].documents[0]).toMatchObject(attachment);
  });
  it("не теряет существующий файл при ошибке замены и позволяет повторить попытку", async () => {
    const initial = staff([{...doc(),...attachment}]);
    const form = editor(initial);
    form.tab("Сертификаты");
    hooks.copy.mockRejectedValueOnce(new Error("Источник недоступен"));
    await button(form.list("documents"),"Заменить файл").onClick!();
    expect(text(form.render())).toContain("Не удалось прикрепить файл");
    expect(text(form.list("documents"))).toContain(attachment.fileName);
    hooks.open.mockRejectedValueOnce(new Error("Нет доступа"));
    await button(form.list("documents"),"Открыть").onClick!();
    expect(text(form.render())).toContain("Не удалось открыть файл");
    const replacement = { ...attachment, fileName:"новый файл.pdf", relativePath:"attachments/staff/qa/next.pdf", sha256:"b".repeat(64) };
    hooks.copy.mockResolvedValueOnce(replacement);
    await button(form.list("documents"),"Заменить файл").onClick!();
    expect(text(form.render())).not.toContain("Не удалось");
    await form.save();
    expect(form.onSave.mock.calls[0][0].documents[0]).toMatchObject({...replacement,disclosureBlocked:true,verifiedOn:""});
    expect(initial.documents[0]).toMatchObject(attachment);
  });
  it("отмена выбора файла не меняет карточку", async () => {
    hooks.pick.mockResolvedValueOnce(null);
    const initial = staff([doc()]);
    const form = editor(initial);
    form.tab("Сертификаты");
    await button(form.list("documents"),"Добавить файл").onClick!();
    await form.save();
    expect(hooks.copy).not.toHaveBeenCalled();
    expect(form.onSave.mock.calls[0][0]).toEqual({...initial,role:"Инженер QA"});
  });
  it.each(["C:\\Данные.pdf\\документ.txt", "/данные/file.pdf.TXT", "/папка.png/без расширения", "pdf", "C:\\Тест\\имя.", "/тест/.pdf"])(
    "отклоняет неподходящий путь до копирования и принимает повторный выбор PDF (%s)", async path => {
      const form = editor(staff([doc()]));
      form.tab("Сертификаты");
      hooks.pick.mockResolvedValueOnce(path);
      await button(form.list("documents"),"Добавить файл").onClick!();
      expect(hooks.copy).not.toHaveBeenCalled();
      expect(text(form.render())).toContain("Неподдерживаемый формат");
      expect(text(form.render())).not.toContain(path);
      await button(form.list("documents"),"Добавить файл").onClick!();
      expect(text(form.render())).not.toContain("Не удалось прикрепить файл");
      expect(text(form.render())).not.toContain("Неподдерживаемый формат");
      expect(hooks.copy).toHaveBeenCalledOnce();
      await form.save();
      expect(form.onSave.mock.calls[0][0].documents[0]).toMatchObject(attachment);
    },
  );
  it.each(["PDF", "png", "JPG", "Jpeg", "doc", "DocX"])("принимает файл с расширением %s и точками в имени", async extension => {
    const form = editor(staff([doc()]));
    form.tab("Сертификаты");
    const fileName = "Сертификат № 1.2." + extension;
    const path = "C:\\Папка № 2\\" + fileName;
    hooks.pick.mockResolvedValueOnce(path);
    hooks.copy.mockResolvedValueOnce({...attachment, fileName});
    await button(form.list("documents"),"Добавить файл").onClick!();
    expect(hooks.pick.mock.calls[0][1]).toContain(extension.toLowerCase());
    expect(hooks.copy).toHaveBeenCalledExactlyOnceWith(path, "staff", expect.any(String));
    expect(text(form.list("documents"))).toContain(fileName);
    expect(text(form.render())).not.toContain("Не удалось прикрепить файл");
  });
  it("при отмене и отказе сохраняет старое вложение TXT с подтверждением, после пустого PNG разрешает заменить его корректным", async () => {
    const previous = {...doc(),...attachment,fileName:"Архив.txt",relativePath:"staff/attachments/legacy.txt",mimeType:"text/plain",
      verifiedOn:"2026-02-01",verificationSource:"Учебный реестр",disclosureBlocked:false};
    const initial = staff([previous]);
    const form = editor(initial);
    form.tab("Сертификаты");
    const replace = () => button(form.list("documents"),"Заменить файл").onClick!();
    hooks.pick.mockResolvedValueOnce(null).mockResolvedValueOnce("C:\\Тест\\Замена.txt");
    await replace();
    expect(hooks.copy).not.toHaveBeenCalled();
    expect(text(form.render())).not.toContain("Не удалось прикрепить файл");
    await replace();
    expect(hooks.copy).not.toHaveBeenCalled();
    expect(text(form.render())).toContain("Неподдерживаемый формат");
    hooks.pick.mockResolvedValueOnce("C:\\Тест\\Пустой.png");
    hooks.copy.mockRejectedValueOnce("Размер вложения должен быть больше нуля и не превышать 100 МБ");
    await replace();
    expect(text(form.render())).toContain("Размер вложения должен быть больше нуля");
    expect(text(form.render())).not.toContain("Неподдерживаемый формат");
    expect(text(form.list("documents"))).toContain(previous.fileName);
    await form.save();
    expect(form.onSave.mock.calls[0][0].documents).toEqual([previous]);
    const next = {...attachment,fileName:"Новый.PnG",relativePath:"staff/attachments/next.PnG",mimeType:"image/png",sha256:"c".repeat(64)};
    hooks.pick.mockResolvedValueOnce("C:\\Тест\\Новый.PnG");
    hooks.copy.mockResolvedValueOnce(next);
    await replace();
    expect(text(form.render())).not.toContain("Не удалось прикрепить файл");
    expect(text(form.render())).not.toContain("Размер вложения");
    expect(hooks.copy).toHaveBeenCalledTimes(2);
    await form.save();
    expect(form.onSave.mock.calls[1][0].documents).toEqual([{
      ...previous,...next,verifiedOn:"",verificationSource:"",disclosureBlocked:true,
    }]);
    expect(initial.documents).toEqual([previous]);
  });
});
