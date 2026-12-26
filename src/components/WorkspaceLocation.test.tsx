import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { WorkspaceLocation } from "./WorkspaceLocation";

it.each([
  [String.raw`\\server\Договоры\Тендерный отдел\ProductData`, "Тендерный отдел / ProductData"],
  ["/Volumes/СБК/" + "ю".repeat(220) + "/Данные", "ю".repeat(220) + " / Данные"],
  ["ProductData (режим предпросмотра)", "ProductData (режим предпросмотра)"],
])("сохраняет полный путь и режим в доступном описании кнопки, пример %#", (path, name) => {
  const html = renderToStaticMarkup(
    <WorkspaceLocation path={path} mode="Режим просмотра" status="is-viewer" onOpen={vi.fn()} />,
  );
  expect(html).toContain('<strong>' + name + '</strong>');
  expect(html).toContain('aria-label="Открыть настройки рабочей папки"');
  expect(html).toContain('aria-describedby="sidebar-workspace-path"');
  expect(html).toContain('id="sidebar-workspace-path"');
  expect(html).toContain('role="tooltip"');
  expect(html).toContain('<strong>Рабочая папка · Режим просмотра</strong><div>' + path + '</div>');
  expect(html).not.toContain('title=');
});
