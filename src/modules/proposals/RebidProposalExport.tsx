import { useRef, useState } from "react";
import { Dialog } from "../../components/Dialog";
import { useRecords } from "../../hooks/useRecords";
import { trackedOperation } from "../../lib/activity";
import { chooseDirectory } from "../../lib/files";
import { invoke } from "../../lib/networkDiagnostics";
import type { VatRate } from "../calculator/types";
import type { RebidStep } from "../procurement/domain";
import type { ProcurementData } from "../procurement/types";
import { money } from "../procurement/documents";
import { createProposal } from "./defaults";
import { buildProposalDocumentPublic, proposalExportAssets, safeProposalFileName } from "./exportPublic";
import { ProposalStarterFields } from "./ProposalStarterFields";
import { latestProposalTemplates } from "./ProposalTemplateLibrary";
import { sourcePrice } from "./sources";
import { getStarterForm, STARTER_APPEARANCES, starterFormIssues, type StarterFormValues } from "./starterForms";
import { assertCustomForm } from "./templateDefinition";
import type { ProposalData, ProposalRenderResult, ProposalTemplate, ProposalTemplateData } from "./types";
import "./proposals.css";

type OfferFormat = "docx" | "pdf";
type OfferFields = { issuer: string; recipient: string; subject: string; validUntil: string };
type OfferFile = { step: number; name: string; document: Awaited<ReturnType<typeof buildProposalDocumentPublic>>; assets: ReturnType<typeof proposalExportAssets> };

function formFor(template: ProposalTemplate): StarterFormValues | undefined {
  if (template.form) assertCustomForm(template.form);
  if (template.form || getStarterForm(template.id)) return { version: 1 as const, id: template.id, values: {} };
}

export async function prepareRebidOffers(
  seed: ReturnType<typeof createProposal>, fields: OfferFields, template: ProposalTemplate,
  steps: ReadonlyArray<Pick<RebidStep, "number" | "price">>, vatRate: VatRate, format: OfferFormat,
  form = formFor(template),
): Promise<OfferFile[]> {
  if (form && form.id !== template.id) throw new Error("Поля относятся к другому бланку. Выберите шаблон повторно.");
  // A batch never inherits an individual proposal’s notes, files or old recipient details.
  const blank = createProposal();
  return Promise.all(steps.map(async ({ number, price }) => {
    const data: ProposalData = {
      ...blank, documentDate: seed.documentDate, number: `${seed.number}-${number}`, title: fields.subject, validUntil: fields.validUntil,
      issuer: { ...blank.issuer, name: fields.issuer }, recipient: { ...blank.recipient, name: fields.recipient },
      lines: [{ ...blank.lines[0], title: fields.subject, unitPrice: sourcePrice(price),
        tax: vatRate === 0 ? { kind: "none" as const } : { kind: "vat" as const, rate: vatRate } }],
      introduction: template.introduction, conclusion: template.conclusion,
      deliveryTerms: template.deliveryTerms ?? "", paymentTerms: template.paymentTerms ?? "",
      template, starterForm: form,
    };
    const assets = proposalExportAssets(data);
    const document = await buildProposalDocumentPublic(data, { mode: "final" });
    return { step: number, name: safeProposalFileName(data, format), document, assets };
  }));
}

export function RebidProposalExport({ item, steps, vatRate, onClose }: {
  item: Pick<ProcurementData, "customer" | "subject">;
  steps: readonly RebidStep[];
  vatRate: VatRate;
  onClose: () => void;
}) {
  const [seed] = useState(createProposal);
  const library = useRecords<ProposalData | ProposalTemplateData>("commercial-proposals");
  const custom = latestProposalTemplates(library.records.flatMap(({ payload, archived }) =>
    !archived && payload.kind === "template" ? [payload] : []));
  const [template, setTemplate] = useState<ProposalTemplate>();
  const drafts = useRef(new Map<string, { template: ProposalTemplate; issuer: string }>());
  const [forms, setForms] = useState<Record<string, StarterFormValues>>({});
  const form = template ? forms[template.id] : undefined;
  const formIssues = form ? starterFormIssues(form, template) : [];
  const [fields, setFields] = useState<OfferFields>({ issuer: "", recipient: item.customer, subject: item.subject, validUntil: seed.validUntil });
  const [format, setFormat] = useState<OfferFormat>("docx");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [batch, setBatch] = useState<{ files: OfferFile[]; directory: string }>();
  const [completed, setCompleted] = useState<number[]>([]);
  const [failures, setFailures] = useState<string[]>([]);
  const inFlight = useRef(false);
  const hasLoss = steps.some((step) => step.loss);
  const locked = busy || Boolean(batch);
  const allCreated = steps.length > 0 && completed.length === steps.length;
  const update = (key: keyof OfferFields, value: string) => setFields((state) => ({ ...state, [key]: value }));
  const chooseTemplate = (id: string) => {
    const previous = drafts.current.get(id);
    const selected = previous?.template ?? [...STARTER_APPEARANCES, ...custom].find((entry) => entry.id === id);
    setFailures([]);
    try {
      const initial = selected && formFor(selected);
      if (initial && !forms[initial.id]) setForms((values) => ({ ...values, [initial.id]: initial }));
      // Keep exactly this revision even if the registry refreshes during editing.
      if (template) drafts.current.set(template.id, { template, issuer: fields.issuer });
      setTemplate(selected && structuredClone(selected));
      update("issuer", previous?.issuer ?? (selected?.form?.company || getStarterForm(id)?.title || ""));
    } catch (reason) {
      setFailures([reason instanceof Error ? reason.message : String(reason)]);
    }
  };
  const exportOffers = async () => {
    if (inFlight.current || !template || formIssues.length || !steps.length || allCreated || (hasLoss && !confirmed)) return;
    inFlight.current = true;
    setBusy(true);
    setFailures([]);
    try {
      let target = batch;
      if (!target) {
        const files = await prepareRebidOffers(seed, fields, template, steps, vatRate, format, form);
        const directory = await chooseDirectory("Папка для коммерческих предложений");
        if (!directory) return;
        target = { files, directory };
        setBatch(target);
      }
      const { files, directory } = target;
      await trackedOperation("КП для шагов переторжки", async () => {
        for (const file of files.filter((entry) => !completed.includes(entry.step))) {
          try {
            await invoke<ProposalRenderResult>("proposal_render", {
              jobId: crypto.randomUUID(), document: file.document, assets: file.assets, format,
              outputPath: `${directory.replace(/[\\/]+$/u, "")}/${file.name}`,
            });
            setCompleted((done) => [...done, file.step]);
          } catch (reason) {
            setFailures((errors) => [...errors, `Шаг ${file.step}. ${reason instanceof Error ? reason.message : String(reason)}`]);
          }
        }
      });
    } catch (reason) {
      setFailures([reason instanceof Error ? reason.message : String(reason)]);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  return <Dialog title="КП для каждого шага" width="860px" onClose={onClose} closeDisabled={busy}>
    <div className="dialog-body module-stack">
      <p>Заполните общие поля один раз. Для каждого шага будет создан отдельный файл со своей ценой.</p>
      {library.loading && <p role="status">Загружаем ваши шаблоны…</p>}
      {library.error && <p className="notice warning">Не удалось обновить библиотеку КП. {library.error}</p>}
      <fieldset className="form-grid" disabled={locked}>
        <label>Фирменный бланк<select value={template?.id ?? ""} onChange={(event) => chooseTemplate(event.target.value)}>
          <option value="">Выберите бланк</option>
          {template && ![...custom, ...STARTER_APPEARANCES].some((entry) => entry.id === template.id) &&
            <option value={template.id} disabled>{template.name} · выбранная редакция {template.version}</option>}
          {custom.length > 0 && <optgroup label="Мои шаблоны">{custom.map((entry) =>
            <option key={entry.id} value={entry.id}>{entry.name} · ред. {entry.version}</option>)}</optgroup>}
          <optgroup label="Встроенные бланки">{STARTER_APPEARANCES.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}</optgroup>
        </select></label>
        <label>Формат<select value={format} onChange={(event) => setFormat(event.target.value as OfferFormat)}><option value="docx">DOCX</option><option value="pdf">PDF</option></select></label>
        <label>Исполнитель<input value={fields.issuer} maxLength={500} onChange={(event) => update("issuer", event.target.value)} /></label>
        <label>Заказчик<input value={fields.recipient} maxLength={500} onChange={(event) => update("recipient", event.target.value)} /></label>
        <label>Предмет КП<input value={fields.subject} maxLength={500} onChange={(event) => update("subject", event.target.value)} /></label>
        <label>Действует до<input type="date" value={fields.validUntil} onChange={(event) => update("validUntil", event.target.value)} /></label>
      </fieldset>
      {template && !getStarterForm(template.id) && <div className="surface compact-card module-stack">
        <strong>{template.name} · редакция {template.version}</strong>
        {template.logo && <span>Логотип — {template.logo.fileName}</span>}
        {form && <ProposalStarterFields value={form} template={template} disabled={locked}
          onChange={(value) => setForms((values) => ({ ...values, [value.id]: value }))} />}
        <details>
          <summary>Текст и условия для всех шагов</summary>
          {([["introduction", "Вступление"], ["deliveryTerms", "Сроки поставки"], ["paymentTerms", "Условия оплаты"],
            ["conclusion", "Заключение"], ["footer", "Нижний колонтитул"]] as const).map(([field, label]) =>
            <label key={field}>{label}<textarea disabled={locked} rows={2} maxLength={20000} value={template[field] ?? ""}
              onChange={(event) => setTemplate({ ...template, [field]: event.target.value })} /></label>)}
        </details>
        {formIssues.length > 0 && <span role="status" className="field-error">{formIssues[0].message}</span>}
      </div>}
      <ul aria-label="Цены предложений">{steps.map((step) => <li key={step.number}>
        Шаг {step.number} · {money(step.price, 2)}{completed.includes(step.number) ? " · создан" : ""}
      </li>)}</ul>
      {hasLoss && <label className="checkbox-row"><input type="checkbox" checked={confirmed} disabled={locked}
        onChange={(event) => setConfirmed(event.target.checked)} />Подтверждаю создание КП для шагов с убытком.</label>}
      {batch && <p role="status">Создано файлов: {completed.length} из {steps.length}. Папка: {batch.directory}</p>}
      {failures.length > 0 && <ul className="notice error" role="alert">{failures.map((failure) => <li key={failure}>{failure}</li>)}</ul>}
    </div>
    <footer className="dialog-actions">
      <button type="button" className="secondary" disabled={busy} onClick={onClose}>Закрыть</button>
      <button type="button" className="primary" disabled={busy || allCreated || !template || formIssues.length > 0 || (hasLoss && !confirmed) || !fields.issuer.trim() || !fields.recipient.trim() || !fields.subject.trim() || !fields.validUntil}
        onClick={() => void exportOffers()}>{busy ? "Создаём файлы…" : allCreated ? "Файлы созданы" : batch ? "Повторить оставшиеся" : "Выбрать папку и создать КП"}</button>
    </footer>
  </Dialog>;
}
