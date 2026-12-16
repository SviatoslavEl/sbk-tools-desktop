import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { emptyStaff, emptyStaffDocument } from "../staff/types";
import { RegistryExportDialog, RegistryExportMenu } from "./RegistryExportMenu";
import { emptyContract, emptyContractDocument } from "./types";

const record = <T,>(id: string, payload: T) => ({
  id, payload, title: id, archived: false, createdAt: "2026-12-16", updatedAt: "2026-12-16",
});

describe("compact registry export", () => {
  it("keeps the list and formats out of the collapsed toolbar", () => {
    const rows = [record("A", { ...emptyStaff(), fullName: "Сотрудник А" })];
    const html = renderToStaticMarkup(
      <RegistryExportMenu module="staff" records={rows} readOnly={false}>
        <button>Таблица CSV</button>
      </RegistryExportMenu>,
    );
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("Экспорт (1)");
    expect(html).not.toContain("Сотрудник А");
    expect(html).not.toContain("Таблица CSV");
  });

  it("offers a selection hint without an empty disclosure and keeps full transfer separate", () => {
    const html = renderToStaticMarkup(
      <RegistryExportDialog module="staff" records={[]} readOnly={false} onClose={vi.fn()}>
        <button disabled>Таблица CSV</button>
      </RegistryExportDialog>,
    );
    expect(html).toContain('role="dialog"');
    expect(html).toContain("Отметьте нужные строки");
    expect(html).not.toContain("Записи и вложения");
    expect(html).toContain("Перенос всего раздела");
    expect(html).toContain("Выбор строк не ограничивает полный перенос");
  });

  it("lists attached staff documents with disclosure status and no transfer action for a viewer", () => {
    const rows = [record("A", { ...emptyStaff(), fullName: "Сотрудник А", disclosureAllowed: false,
      documents: [
        { ...emptyStaffDocument(), relativePath: "attachments/test.pdf", fileName: "Тест.pdf" },
        { ...emptyStaffDocument(), fileName: "Без вложения.pdf" },
      ],
    })];
    const html = renderToStaticMarkup(
      <RegistryExportDialog module="staff" records={rows} readOnly onClose={vi.fn()}>
        <button>Таблица CSV</button>
      </RegistryExportDialog>,
    );
    expect(html).toContain("Экспорт кадров");
    expect(html).toContain("Без разрешения на раскрытие · 1");
    expect(html).toContain("Сотрудник А");
    expect(html).toContain("Тест.pdf");
    expect(html).not.toContain("Без вложения.pdf");
    expect(html).toContain("Таблица CSV");
    expect(html).not.toContain("Перенос всего раздела");
  });

  it("labels contracts, distinguishes missing files and keeps the scrollable list keyboard accessible", () => {
    const rows = [
      record("1", { ...emptyContract(), number: "01", customer: "Тест А", disclosureAllowed: true,
        documents: [{ ...emptyContractDocument(), relativePath: "attachments/1.pdf", name: "Акт" }],
      }),
      record("2", { ...emptyContract(), number: "02", customer: "Тест Б", disclosureAllowed: true }),
    ];
    const html = renderToStaticMarkup(
      <RegistryExportDialog module="contract-experience" records={rows} readOnly={false} onClose={vi.fn()}>
        <button>Таблица CSV</button>
      </RegistryExportDialog>,
    );
    expect(html).toContain("Экспорт договоров");
    expect(html).toContain("Записи и вложения (2)");
    expect(html).toContain('<ul tabindex="0" aria-label="Отмеченные записи и вложения">');
    expect(html).toContain("01 · Тест А");
    expect(html).toContain("Акт");
    expect(html).toContain("02 · Тест Б");
    expect(html).toContain("Файлы не приложены");
    expect(html).not.toContain("Без разрешения на раскрытие");
  });
});
