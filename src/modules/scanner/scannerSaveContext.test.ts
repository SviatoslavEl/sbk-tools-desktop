import { describe, expect, it } from "vitest";
// @ts-expect-error Node's built-in module is available in Vitest, not the browser tsconfig.
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("./Scanner.tsx", import.meta.url), "utf8");

describe("scanner save source context", () => {
  it("captures a single source fingerprint before either asynchronous path picker", () => {
    const save = source.slice(source.indexOf("const processDocument = async"), source.indexOf("const cancel = async"));
    const capture = save.indexOf("const expectedSourceFingerprint = sourceSession.sourceFingerprint;");
    expect(capture).toBeGreaterThan(0);
    expect(capture).toBeLessThan(save.indexOf("await chooseDirectory("));
    expect(capture).toBeLessThan(save.indexOf("await chooseSavePath("));
    expect(save).toContain("protocolVersion: 2, expectedSourceFingerprint, inputPath");
    expect(save).not.toContain("expectedSourceFingerprint: previewSession.current");
    const guard = source.slice(source.indexOf("const watchDocument ="), source.indexOf("const chooseDocument ="));
    expect(save).toContain("const saveStillCurrent = watchDocument();");
    expect(guard).toContain("source?.sourceGeneration === generation");
    expect(guard).toContain("!activeJobRef.current");
    expect(guard).toContain("intelligenceOcrUi.current.settingsKey === intelligenceOcrSettingsKey");
    expect(save).toContain("if (!saveStillCurrent())");
    expect(save).toContain("if (!await sourceSession.verifySource() || !saveStillCurrent()) return;");
    expect(save).toContain('catch (reason) { if (saveStillCurrent()) { setReadyPreviewKey(""); setError(String(reason), "document"); } return; }');
  });

  it("keeps the previous result on cancellation and never clears another job", () => {
    const split = source.slice(source.indexOf("if (outputPageMode === \"blocks\" && outputDirectory)"), source.indexOf("if (!outputPath) return;", source.indexOf("if (outputPageMode === \"blocks\" && outputDirectory)")));
    const prompt = split.indexOf("await confirmAction(");
    expect(prompt).toBeGreaterThan(0);
    const guard = split.indexOf("if (!saveStillCurrent()) return;", prompt);
    expect(guard).toBeGreaterThan(prompt);
    for (const effect of ["setResultPath(", "setResultKind(", "setWarnings(", "splitPlan.current = plan", "await runSplitPlan("]) {
      expect(split.indexOf(effect)).toBeGreaterThan(guard);
    }
    expect(split).toContain("if (ownedJob && activeJobRef.current === ownedJob)");
  });

  it("guards replacement both before and after the asynchronous input chooser", () => {
    const choose = source.slice(source.indexOf("const chooseDocument = async"), source.indexOf("const openDocumentPath = async"));
    const replace = source.slice(source.indexOf("const openDocumentPath = async"), source.indexOf("const clearDocument ="));
    expect(choose).toContain("if (activeJobRef.current || mergeInspecting)");
    expect(replace).toContain("if (activeJobRef.current || mergeInspecting)");
    expect(choose).toContain("await openDocumentPath(path)");
    expect(source).toContain('disabled={!!activeJob || mergeInspecting} onClick={() => void chooseDocument()}');
  });

  it("clearing is disabled during processing and retires queued or late previews", () => {
    const clear = source.slice(source.indexOf("const clearDocument ="), source.indexOf("const chooseBatch = async"));
    expect(clear).toContain("if (activeJobRef.current || mergeInspecting) return;");
    expect(clear).toContain("previewDebounce.current!.cancel();");
    expect(clear).toContain('latestPreviewJob.current = "";');
    expect(clear).toContain("previewSession.current!.clear();");
    expect(source).toContain('disabled={!!activeJob || mergeInspecting} onClick={clearDocument}');
  });
});
