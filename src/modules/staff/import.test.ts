import { describe, expect, it } from "vitest";
import { detectStaffMapping, formatStaffList, mapStaffRows, staffImportFields } from "./import";
import { parseCsv, toCsv } from "../../lib/csv";
import { applyStaffImportOverrides, buildStaffImportOverride } from "./importOverrides";
import { mergeStaffImportUpdate } from "./Staff";
import { matchStaff, type StaffSelectionCriteria } from "./selection";
import { emptyOrganizationalAssignment, emptyStaff, emptyStaffDocument } from "./types";

describe("импорт реестра кадров", () => {
  it("распознаёт заголовки предоставленного файла и применяет юрлицо с отделом", () => {
    const headers = ["ID сотрудника", "ФИО", "Должность / роль", "Основная специализация", "Дополнительные специализации", "Ключевые компетенции", "Отраслевой опыт", "Стаж, лет", "Стаж* (вспом.), лет", "Сертификаты", "Срок действия сертификатов", "Образование", "Город / страна", "Готовность к командировкам", "Контакты", "Примечание / требует проверки"];
    const mapping = detectStaffMapping(headers);
    const parsed = mapStaffRows([["EMP-001", "Иванов Иван Иванович", "Ведущий аудитор", "Информационная безопасность", "Персональные данные; ИТ-аудит", "ГОСТ; 152-ФЗ", "Финансы; промышленность", "Свыше восьми лет", "8", "CISA; ISO 27001", "до 2030; бессрочно", "Высшее техническое", "Москва", "Да", "+7 900 000-00-00, test@example.ru", "Готов"]], mapping, { legalEntity: "ООО СБК", department: "ИБ", basis: "Штат", status: "Работает" });
    expect(parsed.issues).toEqual([]);
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0].organizationalAssignments[0]).toMatchObject({ legalEntity: "ООО СБК", department: "ИБ", position: "Ведущий аудитор", status: "Работает" });
    expect(parsed.items[0].documents).toHaveLength(3);
    expect(parsed.items[0].documents[0]).toMatchObject({ expiresDate: "2030-12-31", unlimited: false });
    expect(parsed.items[0].documents[1]).toMatchObject({ expiresDate: "", unlimited: true });
    expect(parsed.items[0].experienceYears).toBe(8);
    const defaultSelection: StaffSelectionCriteria = { procurementTitle: "", keywords: "ГОСТ", legalEntity: "ООО СБК", department: "ИБ", position: "Ведущий аудитор", status: "Работает", minExperienceYears: 0, maxHourlyRate: 0, location: "", travelRequired: false, availableFrom: "", availableTo: "", validDocumentsOnly: true, disclosureOnly: false };
    expect(matchStaff(parsed.items[0], defaultSelection, "2026-08-28").score).toBeGreaterThan(0);
  });

  it("при обновлении из неполного файла сохраняет отсутствующие поля и документы", () => {
    const mapping = detectStaffMapping(["ФИО", "Телефон"]);
    const [imported] = mapStaffRows([["Иванов Иван", "+7 999 111-22-33"]], mapping).items;
    const assignment = { ...emptyOrganizationalAssignment(), legalEntity: "ООО СБК", department: "ИТ", position: "Инженер", status: "Работает" as const };
    const document = { ...emptyStaffDocument("contract"), name: "Трудовой договор" };
    const previous = { ...emptyStaff(), fullName: "Иванов Иван", role: "Инженер", notes: "Не стирать", organizationalAssignments: [assignment], documents: [document] };
    const updated = mergeStaffImportUpdate(previous, imported, mapping);
    expect(updated.phone).toBe("+7 999 111-22-33");
    expect(updated.notes).toBe("Не стирать");
    expect(updated.documents).toEqual([document]);
    expect(updated.organizationalAssignments[0]).toMatchObject({ legalEntity: "ООО СБК", department: "ИТ", position: "Инженер" });
  });
});

describe("возврат выгрузок кадров в реестр", () => {
  const headers = ["ФИО", "Юрлицо", "Отдел", "Должность", "Основание", "Статус",
    "Основная специализация", "Компетенции", "Отрасли", "Телефон", "Email", "Стаж"];
  const values = ["Сотрудник «А»", "Тест", "Проекты", "Аналитик", "Трудовой договор", "Работает",
    "ИБ", "ISO 27001, Аудит", "ИТ, Банки", "+7 (900) 000-00-00", "example@example.test", "2.5"];
  it.each(["XLSX", "CSV"])("заново читает все поля %s, включая списки, телефон с плюсом и дробный стаж", format => {
    const [names, row] = format === "CSV"
      ? parseCsv(toCsv([...headers, "Документов"], [[...values, 3]]))
      : [headers, values];
    const mapping = detectStaffMapping(names);
    expect(Object.values(mapping).filter(index => index >= 0)).toHaveLength(12);
    const { items: [item], issues } = mapStaffRows([row], mapping);
    expect(issues).toEqual([]);
    expect(item).toMatchObject({
      fullName: values[0], role: values[3], primarySpecialization: "ИБ", competencies: ["ISO 27001","Аудит"],
      industries: ["ИТ","Банки"], phone: values[9], email: values[10], experienceYears: 2.5, documents: [],
    });
    expect(item.organizationalAssignments[0]).toMatchObject({
      legalEntity: "Тест", department: "Проекты", position: "Аналитик", engagementType: "Трудовой договор", status: "Работает",
    });
    const previous = {...item, experienceYears: 4, experienceNotes: "Ручной комментарий", documents: [emptyStaffDocument()]};
    const updated = mergeStaffImportUpdate(previous,item,mapping,row);
    expect(updated).toMatchObject({experienceYears:2.5, experienceNotes:"Ручной комментарий", documents:previous.documents});
    expect(updated.organizationalAssignments).toEqual(previous.organizationalAssignments);
  });

  it("каждое известное имя колонки назначается ровно одному полю", () => {
    for (const [field,,aliases] of staffImportFields) for (const alias of aliases) {
      const mapping = detectStaffMapping(["Не назначено", "  " + alias.toUpperCase().replace(/ /g,"\u00a0  ") + "  "]);
      expect(Object.entries(mapping).filter(([, i])=>i>=0),alias).toEqual([[field,1]]);
    }
    const unknown = ["Начало стажа", "Дата окончания стажа", "Стаж в месяцах", "Профильный стаж, лет",
      "Проектный стаж, лет", "Стажёр", "Дата выдачи", "Источник компетенций", "Документов", "Стаж подтверждён"];
    expect(Object.values(detectStaffMapping(unknown)).every(i=>i===-1)).toBe(true);
  });

  it("различает старые описания, числовой столбец и даты при перестановке заголовков", () => {
    const fields = ["Стаж","Стаж, лет","Дата начала","Дата окончания","Доступен с","Доступен до","Стаж* (вспом.), лет"];
    const row = ["88","С 2012 года","2020-03-15","2022-05-01","2027-01-03","2028-04-04","7,5"];
    for (const reversed of [false,true]) {
      const mapping = detectStaffMapping(reversed ? [...fields].reverse() : fields);
      const {items:[item],issues} = mapStaffRows([reversed ? [...row].reverse() : row],mapping);
      expect(issues).toEqual([]);
      expect(item).toMatchObject({experienceYears:7.5,experienceNotes:"С 2012 года",startDate:"2020-03-15",
        endDate:"2022-05-01",availableFrom:"2027-01-03",availableTo:"2028-04-04"});
    }
  });

  it.each(["2020-01-10","23.01.2015","с 2012 года","2021–2025","ISO 27001","-4","NaN","1e4","999","999 лет","100.01","100,5 года"])(
    "не принимает «%s» за число лет и не обнуляет прежнее значение", raw => {
      const mapping = detectStaffMapping(["Стаж"]);
      const {items:[invalid],issues} = mapStaffRows([[raw]],mapping);
      expect(issues[0]).toMatch(/Строка 2.*стаж/);
      expect(invalid.experienceConfirmedZero).not.toBe(true);
      expect(mergeStaffImportUpdate({...emptyStaff(),experienceYears:6},invalid,mapping,[raw]).experienceYears).toBe(6);
      const {items:[text]} = mapStaffRows([[raw]],detectStaffMapping(["Описание стажа"]));
      expect(text).toMatchObject({experienceNotes:raw,experienceYears:0});
    });

  it("не смешивает пустое поле с явно указанным нулём и сохраняет ручную правку", () => {
    const mapping = detectStaffMapping(["ФИО","Стаж"]);
    const {items:[empty,zero,positive]} = mapStaffRows([["Тест",""],["Тест","0"],["Тест","3,5"]],mapping);
    const previous = {...emptyStaff(),fullName:"Тест",experienceYears:7,experienceNotes:"Введено вручную"};
    expect(empty.experienceConfirmedZero).not.toBe(true);
    expect(mergeStaffImportUpdate(previous,empty,mapping,["Тест",""])).toMatchObject({experienceYears:7});
    expect(() => mergeStaffImportUpdate(previous,zero,mapping,["Тест","0"])).toThrow(/нулевой стаж/);
    expect(mergeStaffImportUpdate(previous,zero,mapping,["Тест","0"],{zeroDecision:"keep"})).toMatchObject({
      experienceYears:7,experienceNotes:"Введено вручную",
    });
    expect(mergeStaffImportUpdate(emptyStaff(),zero,mapping,["Тест","0"])).toMatchObject({
      experienceYears:0,experienceConfirmedZero:true,
    });
    const reset = mergeStaffImportUpdate(previous,zero,mapping,["Тест","0"],{zeroDecision:"replace"});
    expect(reset).toMatchObject({experienceYears:0,experienceConfirmedZero:true,experienceNotes:"Введено вручную"});
    const patch = buildStaffImportOverride(positive,{...positive,experienceYears:4.5});
    const [edited] = applyStaffImportOverrides([positive],new Map([[0,patch]]));
    expect(mergeStaffImportUpdate(reset,edited,mapping,["Тест","3,5"])).toMatchObject({
      experienceYears:4.5,experienceConfirmedZero:false,experienceNotes:"Введено вручную",
    });
  });

  it("принимает верхнюю границу, отклоняет невозможные числа и учитывает ручную правку пустой ячейки", () => {
    const mapping = detectStaffMapping(["ФИО", "Стаж"]);
    const {items:[empty,max],issues} = mapStaffRows([["Тест",""],["Тест","100"]],mapping);
    expect(issues).toEqual([]);
    const old = {...emptyStaff(), experienceYears: 2, experienceNotes: "Вручную"};
    expect(mergeStaffImportUpdate(old,max,mapping,["Тест","100"])).toMatchObject({experienceYears:100, experienceNotes:"Вручную"});
    for (const experienceYears of [999, 100.1, -1, NaN, Infinity]) {
      expect(() => mergeStaffImportUpdate(old,{...max,experienceYears},mapping,["Тест","100"])).toThrow(/100 лет/);
    }
    const manual = {experienceYears: 8.5, experienceNotes: "По трудовой книжке"};
    const override = buildStaffImportOverride(empty, {...empty,...manual});
    const [reviewed] = applyStaffImportOverrides([empty],new Map([[0,override]]));
    expect(mergeStaffImportUpdate(old,reviewed,mapping,["Тест",""],{manual:override.fields})).toMatchObject(manual);
  });

  it.each(["CSV","XLSX"])("сохраняет состав компетенций и отраслей в %s при знаках препинания внутри элемента", format => {
    for (const entries of [
      ["Сети, связь","Разработка"], ["Сети, связь"], ["Аудит; контроль","Экспертиза"],
      ['ООО "Тест", ИТ','Банки; финансы'], ["Несколько\nстрок", "Аудит"], ["Не указано"],
      ["-Перечень", "ГОСТ"], ["Отрасль 1","Отрасль 2"], [],
    ]) {
      const row = [...values];
      row[7] = formatStaffList(entries);
      row[8] = formatStaffList([...entries].reverse());
      const [names, cells] = format === "CSV" ? parseCsv(toCsv(headers, [row])) : [headers, row];
      const mapping = detectStaffMapping(names);
      const {items:[person],issues} = mapStaffRows([cells],mapping);
      expect(issues).toEqual([]);
      expect(person.competencies).toEqual(entries);
      expect(person.industries).toEqual([...entries].reverse());
      const updated = mergeStaffImportUpdate(emptyStaff(),person,mapping,cells);
      expect(updated.competencies).toEqual(entries);
      expect(updated.industries).toEqual([...entries].reverse());
    }
  });
});
