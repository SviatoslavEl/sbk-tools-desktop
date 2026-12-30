import type { ContractData } from "../contracts/types";
import type { StoredRecord } from "../../lib/storage";

export type ContractRecord = StoredRecord<ContractData>;
/** Amounts are integer minor units. Dates are local calendar dates YYYY-MM-DD. Percentages are 0–100, not fractions. */
export interface Progress {
  id: string;
  date: string;
  percent: number;
  previous?: number;
  reason?: string;
  tasks?: { name: string; weight: number; done: boolean }[];
}
export interface Stage {
  id: string;
  name: string;
  amount: number;
  weight?: number;
  assignment?: string;
  scope?: string;
  start?: string;
  end?: string;
  actualStart?: string;
  actualEnd?: string;
  manager?: string;
  progress: Progress[];
}
export interface Part {
  stageId: string;
  amount: number;
}
export interface Basis {
  id: string;
  kind: "Акт" | "УПД" | "Счёт" | "Допсоглашение" | "Платёж" | "Иное";
  number: string;
  date: string;
  amount: number;
  parts: Part[];
  attachmentId?: string;
  acceptanceId?: string;
  sent?: string;
  signed?: string;
  accepted?: string;
  received?: string;
  billed?: boolean;
  note?: string;
  lineIds?: string[];
  corrects?: string;
}
export type DueEvent = "contract" | "advance" | "acceptance" | "invoice" | "received";
export interface Rule {
  events: DueEvent[];
  days: number;
  working: boolean;
  includeFirst: boolean;
  roll: "next" | "previous" | "none";
}
export interface Reschedule {
  id: string;
  date: string;
  due: string;
  basis: string;
  promise: boolean;
  manager?: string;
  action?: string;
}
export interface Line {
  id: string;
  kind: "Аванс" | "Промежуточный" | "Расчёт" | "Удержание";
  amount: number;
  parts: Part[];
  basis?: string;
  original?: string;
  due?: string;
  rule?: Rule;
  forecast?: string;
  changes: Reschedule[];
  invoiceRequired?: boolean;
}
export interface Terms {
  calendar?: import("./calendar").ProductionCalendar;
  id: string;
  date: string;
  basis: string;
  amount: number;
  currency: string;
  vat?: string;
  approved: boolean;
  stages: Stage[];
  lines: Line[];
}
/** Attribution of an existing balance. This is not a dated bank transaction. */
export interface OpeningAllocation extends Part {
  lineId: string;
}
export interface Legacy {
  paidAmount: number;
  paymentStatus: string;
  paymentPlannedDate: string;
  paymentActualDate: string;
  actsStatus: string;
  source: string;
  asOf?: string;
  replaced?: number;
  allocations?: OpeningAllocation[];
}
export interface PaymentPlan {
  reconciledAt?: string;
  priorReconciliations?: string[];
  pendingReconciliations?: string[];
  versions: Terms[];
  documents: Basis[];
  reconciled: boolean;
  legacy?: Legacy;
  parentId?: string;
  groupBy?: "parent" | "children";
  limit?: number;
}
export interface Allocation {
  id: string;
  contractId: string;
  amount: number;
  lineId?: string;
  stageId?: string;
  date?: string;
}
export interface Operation {
  id: string;
  amount: number;
  date: string;
  payer: string;
  recipient: string;
  currency: string;
  confirmation: string;
  number?: string;
  purpose?: string;
  source?: string;
  account?: string;
  payerInn?: string;
  externalId?: string;
  fingerprint?: string;
  batchId?: string;
  refundOf?: string;
  reason?: string;
  attachmentId?: string;
  allocations: Allocation[];
  replacesOpening?: boolean;
  cancelled?: boolean;
  history?: { date: string; allocations: Allocation[]; reason: string }[];
}
export interface Audit {
  at: string;
  author: string;
  source: string;
  action: string;
  batchId?: string;
  ids?: string[];
  prior?: Operation[];
}
export interface Ledger {
  timeZone?: string;
  revision: number;
  operations: Operation[];
  audit: Audit[];
}
export interface Change {
  confirmedOpeningReallocation?: string;
  documents?: Record<string, import("../contracts/types").ContractDocument[]>;
  plans?: Record<string, PaymentPlan>;
  operations?: Operation[];
  action: string;
  source?: string;
  batchId?: string;
}
export type Commit = (change: Change) => Promise<void>;
export interface PaymentQuery {
  date: string;
  from: string;
  to: string;
}
export interface StageResult extends Stage {
  percent: number | null;
  accepted: number;
  paid: number;
  remaining: number;
  overdue: number;
  billed: number;
  action: string;
  due?: string;
}
export interface LineResult extends Line {
  paid: number;
  remaining: number;
  overdue: number;
  daysLate: number;
  due?: string;
  forecast?: string;
  status: string;
  explanation: string;
  action: string;
  manager: string;
  billed: number;
  toBill: number;
  needsAllocation?: boolean;
}
export interface Indicators {
  base: number;
  performed: number;
  accepted: number;
  paid: number;
  remaining: number;
  excess: number;
  overdue: number;
  upcoming: number;
  billed: number;
  turnover: number;
  progressPct: number | null;
  acceptedPct: number | null;
  paidPct: number | null;
}
export interface Flow {
  id: string;
  date: string;
  amount: number;
  operation: Operation;
  allocation: Allocation;
}
export interface ContractResult extends Indicators {
  id: string;
  record: ContractRecord;
  plan: PaymentPlan;
  terms: Terms;
  currency: string;
  stages: StageResult[];
  lines: LineResult[];
  documents: Basis[];
  flows: Flow[];
  opening: number;
  openingUnallocated: number;
  openingAllocations: OpeningAllocation[];
  paidKnown: boolean;
  receiptsChecked: boolean;
  checkedThrough?: string;
  overdueKnown: boolean;
  reconciliationStatus: string;
  calculationHint: string;
  calculationNote: string;
  unallocated: number;
  open: number;
  needsReview: boolean;
  issues: string[];
  action: string;
  excluded?: boolean;
  lastPayment?: string;
  nextDue?: string;
  firstOverdue?: string;
  groupTotal?: number;
}
export interface Totals extends Indicators {
  currency: string;
  count: number;
  checked: number;
  calculable: number;
  paidKnown: number;
  overdueKnown: number;
  progressBase: number;
  acceptedBase: number;
  paidBase: number;
}
export interface Snapshot extends PaymentQuery {
  contracts: ContractResult[];
  totals: Totals[];
  operations: Operation[];
}
