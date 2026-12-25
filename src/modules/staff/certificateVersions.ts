import { emptyStaffDocument, type StaffData, type StaffDocument } from "./types";
import { calendarDate } from "./selection";

const identity: Array<keyof StaffDocument> = [
  "category","type","name","seriesNumber","issuer","issuedDate","expiresDate","unlimited","evidenceKind",
  "relativePath","sha256","renewalOf",
];

function withoutVerification(doc:StaffDocument):StaffDocument {
  return {...doc,verifiedOn:"",verificationSource:"",disclosureBlocked:true};
}

/** Comments, exam date and legacy register notes are not a new identity. */
export function editDocument(doc:StaffDocument, patch:Partial<StaffDocument>):StaffDocument {
  const next = {...doc,...patch};
  if(doc.category!=="certificate" && next.category!=="certificate") return next;
  if(!identity.some(key=>doc[key]!==next[key])) return next;
  // Do not turn a pristine blank row into a restricted historical attachment.
  const requiresReview=doc.relativePath || next.relativePath || doc.verifiedOn || doc.verificationSource || doc.renewalOf;
  return requiresReview ? withoutVerification(next) : next;
}

export function resetOwnerProofs(person:StaffData) {
  return (person.documents||[]).map(d=>d.category==="certificate" ? withoutVerification(d) : d);
}

export function newCertificateVersion(previous:StaffDocument, expiresDate="", unlimited=false): StaffDocument {
  return {...emptyStaffDocument("certificate"), renewalOf:previous.id, name:previous.name, type:previous.type,
    issuer:previous.issuer, evidenceKind:previous.evidenceKind, disclosureBlocked:true, expiresDate, unlimited};
}

export const isExtension = (old:StaffDocument, next:StaffDocument) =>
  old.category==="certificate" && next.category==="certificate" && !old.unlimited && calendarDate(old.expiresDate)
  && (next.unlimited || calendarDate(next.expiresDate) && next.expiresDate>old.expiresDate);

/** Split only at Save. A date control can emit several intermediate values. */
export function preserveManualRenewals(before:StaffData|undefined,draft:StaffData):StaffDocument[] {
  if(!before) return draft.documents;
  const previous = new Map((before.documents||[]).map(d=>[d.id,d]));
  const extra: StaffDocument[]=[];
  const docs=draft.documents.map(d=>{
    const old=previous.get(d.id);
    if(!old||!isExtension(old,d))return d;
    const renewed=newCertificateVersion(d,d.expiresDate,d.unlimited);
    // Keep an explicitly selected new attachment, never re-use the old one.
    if(d.relativePath && d.sha256 && d.sha256!==old.sha256) {
      Object.assign(renewed, { relativePath:d.relativePath, fileName:d.fileName, sha256:d.sha256, sizeBytes:d.sizeBytes, mimeType:d.mimeType });
    }
    for (const key of ["seriesNumber","issuedDate","comment","examDate","reportedValidity"] as const) {
      if(d[key]!==old[key]) Object.assign(renewed,{[key]:d[key]});
    }
    extra.push(renewed);
    return before.fullName!==draft.fullName || before.birthDate!==draft.birthDate ? withoutVerification(old) : old;
  });
  return [...docs,...extra];
}
