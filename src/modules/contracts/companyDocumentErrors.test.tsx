import { isValidElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { CompanyDocumentsEditor } from "./CompanyDocumentsEditor";

const state = vi.hoisted(() => ({ index: 0, values: [] as unknown[], choose: vi.fn() }));
vi.mock("../../lib/files", () => ({ chooseOpenPaths: state.choose }));
vi.mock("react", async original => ({
  ...await original<typeof import("react")>(),
  useState(initial: unknown) {
    const index = state.index++;
    if (!(index in state.values)) state.values[index] = initial;
    return [state.values[index], (next: unknown) => { state.values[index] = next; }];
  },
}));

type Props = { children?: ReactNode; role?: string; onClick?: () => void };
function find(node: ReactNode, match: (props: Props) => boolean): Props | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = find(child, match);
      if (found) return found;
    }
  } else if (isValidElement<Props>(node)) {
    return match(node.props) ? node.props : find(node.props.children, match);
  }
}

async function pick() {
  state.values = [];
  const copy = vi.fn(async (path: string) => {
    if (path.endsWith("large.pdf")) throw "Размер вложения должен быть больше нуля и не превышать 100 МБ";
    if (path.endsWith("broken.pdf")) throw new Error("Access denied " + path);
    return { fileName: "OK.PDF", relativePath: "attachment-staging/ok.pdf", mimeType: "application/pdf", sha256: "qa", sizeBytes: 10 };
  });
  const onChange = vi.fn();
  let task: Promise<void> | undefined;
  const render = () => {
    state.index = 0;
    return CompanyDocumentsEditor({ documents: [], onChange, upload: run => task = run(copy), readOnly: false, revealKey: 0 });
  };
  find(render(), props => props.children === "Добавить файлы")!.onClick!();
  await task;
  return { copy, onChange, message: find(render(), props => props.role === "alert")?.children };
}

describe("company document picker errors", () => {
  it("explains unsupported formats without copying or exposing a Windows path", async () => {
    state.choose.mockResolvedValueOnce(["C:\\Закрыто\\Неверный.txt"]);
    const { message, copy, onChange } = await pick();
    expect(message).toBe("Неподдерживаемый формат файла «Неверный.txt». Выберите файл в формате PDF, DOC, DOCX, XLS, XLSX, ODT, ODS, RTF, PNG, JPG, JPEG, TIF, TIFF, WEBP или ZIP.");
    expect(copy).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });
  it("preserves valid files and the size warning without leaking native errors", async () => {
    state.choose.mockResolvedValueOnce(["/private/bad.exe", "/private/large.pdf", "/private/broken.pdf", "/private/OK.PDF"]);
    const { message, copy, onChange } = await pick();
    expect(copy).toHaveBeenCalledTimes(3);
    expect(onChange).toHaveBeenCalledWith([expect.objectContaining({ fileName: "OK.PDF" })]);
    expect(message).toContain("Неподдерживаемый формат файла «bad.exe»");
    expect(message).toContain("100 МБ");
    expect(message).toContain("Проверьте доступ");
    expect(message).not.toMatch(/Error:|Access denied|private/);
  });
  it("does not display paths in picker failures", async () => {
    state.choose.mockRejectedValueOnce(new Error("/private/hidden"));
    expect((await pick()).message).toBe("Не удалось выбрать документ. Проверьте доступ к папке и повторите выбор.");
  });
});
