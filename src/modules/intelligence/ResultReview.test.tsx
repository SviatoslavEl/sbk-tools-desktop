import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ResultReview } from "./ResultReview";
import { auditIntelligenceResult } from "./resultEvidence";
import type { IntelligenceItem } from "./workbenchTypes";

const review = (text: string) => {
  const item: IntelligenceItem = { id: "card", title: "Техническое сопровождение", destination: "procurement", fields: {}, selectedFields: [], sourceIds: ["qa"] };
  const { findings, coverage } = auditIntelligenceResult([item], [{ id: "qa", name: "Условия", text }]);
  const noop = () => undefined;
  return renderToStaticMarkup(<ResultReview item={item} index={0} findings={findings} coverage={coverage} reviewed={[]}
    onReview={noop} onAddCoverage={noop} onEditField={noop} onExcludeField={noop} />);
};

describe("procurement condition actions", () => {
  it("offers one action when the same literal quote restores several certificates", () => {
    const html = review("CISA — не менее 2 специалистов; CISSP — не менее 1 специалиста");
    expect(html.match(/Добавить точное условие в требования/gu)).toHaveLength(1);
    expect(html.match(/type="checkbox"/gu)).toHaveLength(1);
    expect(html).toContain("CISA"); expect(html).toContain("CISSP");
  });
  it("keeps decisions separate for distinct source clauses", () => {
    const html = review("CISA — не менее 2 специалистов\nCISSP — не менее 1 специалиста");
    expect(html.match(/Добавить точное условие в требования/gu)).toHaveLength(2);
    expect(html.match(/type="checkbox"/gu)).toHaveLength(2);
  });
});
