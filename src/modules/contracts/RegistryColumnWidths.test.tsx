import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readRegistryWidths, registryLayout, useRegistryColumnWidths } from "./RegistryColumnWidths";

const columns = [
  { key: "name", label: "Название", width: 150 },
  { key: "role", label: "Роль", width: 130 },
  { key: "status", label: "Статус", width: 110 },
];

function TestRegistry({ name }: { name: Parameters<typeof useRegistryColumnWidths>[0] }) {
  const sizing = useRegistryColumnWidths(name, columns, ["name", "status"]);
  return <>
    {sizing.resetButton}
    <table {...sizing.tableProps}>
      {sizing.colgroup}
      <thead><tr><th /><th>Название{sizing.grip("name", "Название")}</th><th>Статус{sizing.grip("status", "Статус")}</th><th /></tr></thead>
    </table>
  </>;
}

afterEach(() => vi.unstubAllGlobals());

describe("per-registry column sizes", () => {
  it("accepts only known columns with finite in-range widths", () => {
    expect(readRegistryWidths(columns, { name: 90.75, role: 65536, status: 30, missing: 111 })).toEqual({ name: 91 });
    for (const invalid of [null, [], false, "error", { name: NaN, role: "118", status: Infinity }]) {
      expect(readRegistryWidths(columns, invalid)).toEqual({});
    }
  });

  it("keeps manual widths exact, sharing only remaining space among automatic columns", () => {
    const wide = registryLayout(columns, { name: 260 }, 1000);
    expect(wide.widths).toEqual({ name: 260, role: 270, status: 250 });
    expect(wide.total).toBe(1000);
    expect(wide.pin).toBe(true);
    const narrow = registryLayout(columns, { name: 260 }, 480);
    expect(narrow.widths).toEqual({ name: 260, role: 130, status: 110 });
    expect(narrow.total).toBe(720);
    expect(narrow.pin).toBe(false);
  });

  it("does not reserve space for hidden columns or stretch all-manual columns", () => {
    const custom = { name: 320, role: 210, status: 145 };
    const compact = registryLayout([columns[0], columns[2]], custom, 1200);
    expect(compact.widths).toEqual({ name: 320, status: 145 });
    expect(compact.total).toBe(685);
    expect(registryLayout(columns, custom, 1200).widths).toEqual(custom);
  });

  it.each(["contracts", "staff", "counterparties"] as const)("reads %s settings independently and exposes accessible separators", name => {
    const getItem = vi.fn(() => JSON.stringify({ name: 312, status: 109, role: 505 }));
    vi.stubGlobal("localStorage", { getItem });
    const markup = renderToStaticMarkup(<TestRegistry name={name} />);
    expect(getItem).toHaveBeenCalledWith(`sbk-registry-widths-${name}-v1`);
    expect(markup.match(/role="separator"/g)).toHaveLength(2);
    expect(markup).toContain('aria-label="Ширина столбца «Название»" aria-valuenow="312"');
    expect(markup).toContain('aria-label="Ширина столбца «Статус»" aria-valuenow="109"');
    expect(markup).not.toContain("505px");
    expect(markup).toContain("Сбросить ширину");
  });

  it("remains usable with unavailable or malformed browser preferences", () => {
    for (const getItem of [() => "{", () => { throw new Error("storage is disabled"); }]) {
      vi.stubGlobal("localStorage", { getItem });
      const markup = renderToStaticMarkup(<TestRegistry name="staff" />);
      expect(markup).not.toContain("Сбросить ширину");
      expect(markup).toContain('aria-valuenow="150"');
    }
  });
});
