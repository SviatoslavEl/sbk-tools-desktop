import { describe, expect, it } from "vitest";
import { emptyStaff, emptyStaffDocument, emptyOrganizationalAssignment } from "../staff/types";
import { assessParticipation, emptyParticipationCoverage, suggestedParticipationEvidence } from "./participationCoverage";
import { emptyProcurement, emptyRequirement, type ProcurementDocumentVersion } from "./types";

const today = "2026-11-23";
const clause = "Документация допускает привлечение субподрядчиков.";
const document = (id: string, title: string, text: string): ProcurementDocumentVersion => ({
  documentId: id, versionId: id, fileName: title, mimeType: "application/pdf", sizeBytes: 80, sha256: id, source: "Тест",
  relativePath: `attachments/procurement/${id}.pdf`, addedAt: "2026-11-23T08:00:00.000Z", extractionEngineVersion: "test",
  processingStatus: "Обработан", warnings: [], extractedText: text, fragments: [{ id: "pg1", locator: "Страница 1", text }],
});

function fixture() {
  const tender = emptyProcurement();
  tender.submissionDeadline = "2026-12-01";
  tender.executionEndDate = "2026-12-15";
  tender.partners = [{ id: "p1", name: "ООО Партнёр", responsibility: "", role: "", workShare: 30 }];
  tender.documentVersions = [document("terms", "Условия.pdf", clause), document("license", "Лицензия ОС-123.pdf", "Лицензия ОС-123 ООО Партнёр")];
  const license = { ...emptyRequirement(), text: "Действующая лицензия ОС-123", evidenceKind: "Лицензия" as const };
  const employee = { ...emptyRequirement(), text: "Сертификат CISA и специалист в штате участника." };
  tender.requirements = [license, employee];
  const certificate = { ...emptyStaffDocument("certificate"), id: "c1", name: "CISA", expiresDate: "2027-01-01", relativePath: "cert.pdf" };
  const person = { ...emptyStaff(), fullName: "Учебный сотрудник", disclosureAllowed: true, documents: [certificate],
    organizationalAssignments: [{ ...emptyOrganizationalAssignment(), legalEntity: "ООО Партнёр", status: "Работает", engagementType: "Трудовой договор" }] };
  tender.team = [{ id: "person", sourceModule: "staff", sourceId: "registry", capturedAt: "", title: person.fullName, snapshot: person }];
  const settings = emptyParticipationCoverage();
  settings.ownEntity = "ООО Наше";
  settings.routes.subcontract = { partnerId: "p1", rule: { status: "allowed", versionId: "terms", fragmentId: "pg1", quote: clause } };
  settings.scopes[license.id] = { scope: "other-eligible", text: license.text };
  settings.assignments.subcontract = {
    [license.id]: { holder: "partner", partnerId: "p1", sourceId: "document:license", requirementText: license.text, holderEntity: "ООО Партнёр" },
    [employee.id]: { holder: "partner", partnerId: "p1", sourceId: "staff:person:c1", requirementText: employee.text, holderEntity: "ООО Партнёр" },
  };
  return { tender, settings, license, employee };
}

describe("qualification coverage of procurement routes", () => {
  it("keeps the partner license separate from the bidder-staff requirement", () => {
    const { tender, settings, employee } = fixture();
    settings.scopes[employee.id] = { scope: "other-eligible", text: employee.text };
    const report = assessParticipation(tender, settings, "subcontract", today);
    expect(report.routeStatus).toBe("covered");
    expect(report.ready).toBe(false);
    expect(report.rows.map(({ status }) => status)).toEqual(["covered", "blocked"]);
    expect(report.blockers[0].reason).toContain("участник своими документами");
    expect(suggestedParticipationEvidence(employee, report.sources).map(({ id }) => id)).toEqual(["staff:person:c1"]);
  });

  it("requires a current exact authorization and catches changes to the requirement", () => {
    const { tender, settings, license } = fixture();
    const replacement = document("new-terms", "Новые условия.pdf", "Условия уточнены.");
    tender.documentVersions.push({ ...replacement, documentId: "terms", supersedesVersionId: "terms" });
    tender.requirements[0] = { ...license, text: "Действующая лицензия ЛС-456" };
    const report = assessParticipation(tender, settings, "subcontract", today);
    expect(report.routeStatus).toBe("review");
    expect(report.rows[0].reason).toContain("изменилась");
    expect(report.ready).toBe(false);
  });

  it("requires new verification of proof after the company changes", () => {
    const { tender, settings } = fixture();
    tender.partners[0].name = "ООО Другое";
    const report = assessParticipation(tender, settings, "subcontract", today);
    expect(report.rows[0]).toMatchObject({ status: "review", reason: expect.stringContaining("юридическое лицо") });
  });

  it("accepts the bidder's own active appointment when the partner is the selected bidder", () => {
    const { tender, settings } = fixture();
    settings.routes.partner = { ...settings.routes.subcontract! };
    settings.assignments.partner = { ...settings.assignments.subcontract };
    expect(assessParticipation(tender, settings, "partner", today)).toMatchObject({
      applicant: "ООО Партнёр", ready: true, rows: [{ status: "covered" }, { status: "covered" }],
    });
  });
});
