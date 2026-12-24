import { marginGapMinor, moneyMinor, rubles as moneyFromMinor } from "./money";
import { activeSchedule, stageCharges } from "./financing";
import { amountIssue, MAX_AMOUNT } from "./amount";
import { GroupedNumberInput, numberRangeIssue } from "../../components/GroupedNumberInput";
import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { useRecords } from "../../hooks/useRecords";
import { ConfirmDialog, Dialog } from "../../components/Dialog";
import { exportText, importText } from "../../lib/files";
import { clearDraft, listRecords, readDraft, saveDraft } from "../../lib/storage";
import { useWorkspaceAccess } from "../../lib/workspaceAccess";
import type { ProposalData } from "../proposals/types";
import { proposalFromCalculator } from "../proposals/sources";
import "./calculator-session.css";
import { calculate, competitorComparablePrice, priceScenarios, recommendPrice } from "./engine";
import {
  initialCalculatorData,
  migrateCalculatorData,
  newExpense,
  type CalculatorData,
  type CalculationResult,
  type Competitor,
  type Expense,
  type Subcontractor,
  type VatRate,
} from "./types";

const money = (value: number) => new Intl.NumberFormat("ru-RU", {
  maximumFractionDigits: 2,
  minimumFractionDigits: Number.isInteger(value) ? 0 : 2,
}).format(Number.isFinite(value) ? value : 0) + " ₽";

const percent = (value: number) => Number.isFinite(value) ? `${value.toFixed(1)}%` : "—";
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value));

const NumberValidityContext = createContext<(id: string, invalid: boolean) => void>(() => undefined);

function restoredCalculatorData(value: unknown) {
  try {
    return value ? migrateCalculatorData(value) : clone(initialCalculatorData);
  } catch {
    return clone(initialCalculatorData);
  }
}

function NumberField({ value, onChange, min, max, suffix, decimals = 2 }: {
  value: number;
  onChange: (value: number) => void;
  min?: number;
  max?: number;
  suffix?: string;
  decimals?: 2 | 4;
}) {
  const id = useId();
  const reportValidity = useContext(NumberValidityContext);
  const [text, setText] = useState(String(value));
  useEffect(() => setText((current) => current && Number(current) === value ? current : String(value)), [value]);
  const rubles = suffix === "₽";
  const ceiling = max ?? (rubles ? MAX_AMOUNT : undefined);
  const issue = !text.trim() ? "Введите число." : (rubles && amountIssue(text, decimals)) || numberRangeIssue(text, min, ceiling);
  const invalid = Boolean(issue);
  useEffect(() => {
    reportValidity(id, invalid);
    return () => reportValidity(id, false);
  }, [id, invalid, reportValidity]);
  return <div className="number-field">
    <GroupedNumberInput
      min={min}
      max={ceiling}
      step={rubles ? 10 ** -decimals : undefined}
      aria-describedby={invalid ? id : undefined}
      value={text}
      aria-invalid={invalid}
      onValueChange={(next) => {
        setText(next);
        const numeric = Number(next);
        if (next.trim() !== "" && Number.isFinite(numeric) && !(rubles && amountIssue(next, decimals))) onChange(numeric);
      }}
    />
    {suffix && <span>{suffix}</span>}
    {invalid && <small id={id} role="alert" className="field-error">{issue}</small>}
  </div>;
}

export function Calculator({ openRecordId, onRecordOpened, active = true, onCreateProposal, chatSession }: {
  openRecordId?: string;
  onRecordOpened?: () => void;
  active?: boolean;
  onCreateProposal?: (proposal: ProposalData) => void;
  chatSession?: {
    input: CalculatorData;
    onReturn: (result: CalculationResult, vat: VatRate) => Promise<void>;
  };
} = {}) {
  const workspaceAccess = useWorkspaceAccess();
  const [experienceMode, setExperienceMode] = useState<"guided" | "expert">("guided");
  const [step, setStep] = useState(0);
  const guideRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (active && !chatSession && experienceMode === "guided") guideRef.current?.scrollIntoView({ block: "start" });
  }, [step, experienceMode, active]);
  const steps = ["Основа и цель", "Дополнительные расходы", "Условия сделки", "Конкуренты и риски", "Итоговая цена"];
  const guidance = [
    "Укажите себестоимость, включён ли в неё НДС, и желаемую маржу. Маржа — доля прибыли в цене без НДС; наценка — процент сверх затрат. Если цена уже известна, выберите расчёт прибыли по цене.",
    "Добавьте логистику, комиссию площадки и другие расходы. Проверьте, не включены ли они уже в себестоимость, чтобы не посчитать их дважды. Необязательные расходы можно отключить.",
    "Если есть агент, соисполнители, валютные закупки или отсрочка оплаты, включите соответствующие блоки. Суммы гарантий и ставки вводятся по вашим условиям, а не подставляются как обязательные нормы.",
    "При наличии предложений конкурентов добавьте их и выберите одинаковую базу сравнения. Установите минимально допустимую маржу и порог предупреждения. Этот шаг можно пройти без конкурентов.",
    "Проверьте цену, прибыль и предупреждения. Раскройте формулу, чтобы увидеть состав затрат. Можно вернуться на любой шаг без потери введённых значений. Результат — расчёт по вашим данным, не гарантия победы в закупке.",
  ];
  const visibleStep = (index: number) => experienceMode === "expert" || step === index;
  const saved = useRecords<CalculatorData>("calculator");
  // A chat calculation is a separate, in-memory form. It must not restore,
  // overwrite or discard the regular calculator's draft or saved record.
  const [data, setData] = useState<CalculatorData>(() => restoredCalculatorData(chatSession?.input ?? null));
  // An editor who comes back after viewing can be looking at a calculation
  // someone else already changed, even while the calculator is hidden.
  const editorSession = useMemo(() => ({ editor: workspaceAccess.editor }), [workspaceAccess.editor]);
  const currentAccess = useRef(editorSession);
  currentAccess.current = editorSession;
  const [loadedAccess, setLoadedAccess] = useState(editorSession);
  const detached = editorSession.editor && loadedAccess !== editorSession;
  const syncedData = useRef(data);
  const [draftReady, setDraftReady] = useState(Boolean(chatSession));
  const [recordId, setRecordId] = useState<string | undefined>();
  const [savedStatus, setSavedStatus] = useState("Загружаем черновик…");
  const [formError, setFormError] = useState("");
  const [busy, setBusy] = useState(false);
  const operation = useRef(false);
  const initialRecordRequest = useRef(openRecordId);
  const initialReadGeneration = useRef(0);
  const latestRecordRequest = useRef(openRecordId);
  const lastRecordAttempt = useRef<{ id: string; retry: number } | null>(null);
  latestRecordRequest.current = openRecordId;
  const [initialLoadError, setInitialLoadError] = useState("");
  const [initialRetry, setInitialRetry] = useState(0);
  const draftTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const draftQueue = useRef<Promise<void>>(Promise.resolve());
  const [archiving, setArchiving] = useState(false);
  useEffect(() => { if (!workspaceAccess.editor) setArchiving(false); }, [workspaceAccess.editor]);
  const [lossProposal, setLossProposal] = useState<ProposalData | null>(null);
  const [savedPayload, setSavedPayload] = useState("");
  const hasRecordChanges = !recordId || JSON.stringify(data) !== savedPayload;
  const queueDraft = useCallback((payload: CalculatorData, id: string) => {
    const next = draftQueue.current.catch(() => undefined).then(async () => {
      if (!editorSession.editor || currentAccess.current !== editorSession || detached) {
        throw new Error("Сеанс редактора изменился. Расчёт остался в окне.");
      }
      if (syncedData.current === payload) return;
      await saveDraft("calculator", payload, id);
      if (currentAccess.current === editorSession) syncedData.current = payload;
    });
    draftQueue.current = next;
    return next;
  }, [editorSession, detached]);
  const [invalidNumberFields, setInvalidNumberFields] = useState<Set<string>>(new Set());
  const [activeChart, setActiveChart] = useState<"structure" | "scenario" | "competitors">("structure");
  const result = useMemo(() => calculate(data), [data]);
  const calculationValid = result.valid && invalidNumberFields.size === 0;
  const resultStatus = calculationValid ? result.status : "danger";
  const gap = calculationValid && result.priceNet > 0 && resultStatus === "danger"
    ? marginGapMinor(moneyMinor(result.profit), moneyMinor(result.priceNet), data.minMargin) : 0n;
  const floor = data.minMargin.toLocaleString("ru-RU", {maximumFractionDigits: 12}) + "%";
  const marginLabel = !calculationValid || !result.priceNet ? "—"
    : gap > 0n && Number(result.margin.toFixed(1)) >= data.minMargin ? "< " + floor : percent(result.margin);
  const gapNotice = gap > 0n ? `До маржи ${floor} не хватает ${money(moneyFromMinor(gap))} прибыли при текущей выручке.` : "";
  const scenarios = useMemo(() => priceScenarios(data), [data]);
  const recommendation = useMemo(() => recommendPrice(data), [data]);
  const reportNumberValidity = useCallback((id: string, invalid: boolean) => {
    setInvalidNumberFields((current) => {
      const alreadyInvalid = current.has(id);
      if (alreadyInvalid === invalid) return current;
      const next = new Set(current);
      if (invalid) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  useEffect(() => {
    let active = true;
    if (chatSession || initialRecordRequest.current) return;
    const readGeneration = ++initialReadGeneration.current;
    setInitialLoadError("");
    void readDraft<unknown>("calculator", "new")
      .then((draft) => {
        if (!active || readGeneration !== initialReadGeneration.current) return;
        const restored = restoredCalculatorData(draft);
        syncedData.current = restored;
        setData(restored);
        setLoadedAccess(editorSession);
        setSavedStatus(draft ? "Черновик восстановлен" : "Новый черновик");
        setDraftReady(true);
      })
      .catch(() => { if (active && readGeneration === initialReadGeneration.current) setInitialLoadError("Черновик не удалось прочитать. Запись поверх него остановлена. Проверьте рабочую папку и повторите загрузку."); });
    return () => { active = false; };
  }, [initialRetry]);

  useEffect(() => {
    if (!draftReady || !workspaceAccess.editor || busy || chatSession || detached) return;
    let active = true;
    if (recordId && !hasRecordChanges) { setSavedStatus("Все изменения сохранены в общей базе"); return; }
    if (syncedData.current === data) return;
    if (!calculationValid) {
      setSavedStatus("Исправьте поля — черновик не сохранён");
      return;
    }
    setSavedStatus("Сохраняем черновик…");
    const timer = setTimeout(() => {
      draftTimer.current = undefined;
      void queueDraft(data, recordId || "new")
        .then(() => { if (active) setSavedStatus("Черновик сохранён · запись в базе не изменена"); })
        .catch(() => { if (active) setSavedStatus("Не удалось сохранить черновик — оставьте расчёт открытым и повторите сохранение"); });
    }, 450);
    draftTimer.current = timer;
    return () => { active = false; clearTimeout(timer); if (draftTimer.current === timer) draftTimer.current = undefined; };
  }, [data, draftReady, recordId, workspaceAccess.editor, calculationValid, busy, queueDraft, hasRecordChanges, detached]);

  const update = <K extends keyof CalculatorData>(key: K, value: CalculatorData[K]) =>
    setData((current) => ({ ...current, [key]: value }));

  const runOperation = async (action: () => Promise<void>) => {
    if (operation.current) return false;
    operation.current = true;
    if (draftTimer.current) clearTimeout(draftTimer.current);
    setBusy(true); setFormError("");
    try { await action(); return true; }
    catch (reason) { setFormError(`${reason instanceof Error ? reason.message : String(reason)} Введённые данные остаются в форме.`); return false; }
    finally { operation.current = false; setBusy(false); }
  };
  const preserveCurrent = async (replacesNew = false) => {
    if (!draftReady) return;
    if (detached) {
      if (syncedData.current !== data && !window.confirm("Локальные правки не записаны. Продолжить без их сохранения?")) throw new Error("Переход отменён.");
      return;
    }
    if (replacesNew && !recordId && hasRecordChanges) {
      if (!window.confirm("Новый расчёт ещё не сохранён в базу. Его черновик будет заменён. Продолжить?")) throw new Error("Замена черновика отменена.");
      return;
    }
    if (workspaceAccess.editor && calculationValid) {
      if (syncedData.current === data) return;
      await queueDraft(data, recordId || "new");
    } else if (hasRecordChanges && !window.confirm("Текущий расчёт не сохранён. Продолжить без сохранения?")) {
      throw new Error("Переход отменён.");
    }
  };
  const loadCalculation = async (id: string, preserve = true, fromDashboard = false) => {
    initialReadGeneration.current += 1;
    return runOperation(async () => {
      const records = detached ? await listRecords<CalculatorData>("calculator") : saved.records;
      const record = records.find((item) => item.id === id);
      if (!record) throw new Error("Расчёт не найден. Возможно, его перенесли в архив.");
      if (preserve) await preserveCurrent();
      const draft = await readDraft<unknown>("calculator", record.id);
      if (fromDashboard && latestRecordRequest.current !== id) return;
      const payload = restoredCalculatorData(record.payload);
      const restored = draft ? restoredCalculatorData(draft) : payload;
      syncedData.current = restored;
      setLoadedAccess(editorSession);
      setData(restored);
      setRecordId(record.id); setSavedPayload(JSON.stringify(payload));
      setSavedStatus(draft ? "Восстановлен черновик · нажмите «Сохранить в базу», чтобы обновить запись" : "Открыта сохранённая запись");
    });
  };
  useEffect(() => {
    if (chatSession || !openRecordId) { lastRecordAttempt.current = null; return; }
    if (saved.loading || saved.error || busy || operation.current) return;
    if (lastRecordAttempt.current?.id === openRecordId && lastRecordAttempt.current.retry === initialRetry) return;
    lastRecordAttempt.current = { id: openRecordId, retry: initialRetry };
    const requestedId = openRecordId;
    void loadCalculation(requestedId, !initialRecordRequest.current, true).then((success) => {
      if (latestRecordRequest.current !== requestedId) return;
      if (success) { initialRecordRequest.current = undefined; setInitialLoadError(""); setDraftReady(true); onRecordOpened?.(); }
      else if (!draftReady) setInitialLoadError("Не удалось открыть запрошенный расчёт. Существующие черновики не изменены. Повторите загрузку.");
    });
  }, [openRecordId, saved.loading, saved.error, initialRetry, busy]);

  const reopenShared = () => {
    if (recordId) return loadCalculation(recordId);
    return runOperation(async () => {
      await preserveCurrent();
      const draft = await readDraft<unknown>("calculator", "new");
      const restored = restoredCalculatorData(draft);
      syncedData.current = restored;
      setData(restored);
      setLoadedAccess(editorSession);
      setSavedStatus(draft ? "Черновик восстановлен" : "Новый черновик");
    });
  };

  const saveCalculation = async (duplicate = false) => {
    if (!workspaceAccess.editor) { setFormError("Расчёт доступен локально. Для сохранения в общую базу необходим режим редактора."); return; }
    if (!calculationValid) {
      setFormError(result.issues.find((issue) => issue.blocking)?.message || "Исправьте неверно заполненные числовые поля перед сохранением.");
      return;
    }
    await runOperation(async () => {
      await draftQueue.current.catch(() => undefined);
      if (currentAccess.current !== editorSession) throw new Error("Сеанс редактора изменился. Откройте расчёт повторно.");
      const title = data.name.trim() || "Расчёт без названия";
      const record = await saved.save(title, data, duplicate || detached ? undefined : recordId);
      syncedData.current = data;
      setLoadedAccess(editorSession);
      setRecordId(record.id); setSavedPayload(JSON.stringify(data));
      try { if (!detached && !duplicate && currentAccess.current === editorSession) await clearDraft("calculator", recordId || "new"); }
      catch { setFormError("Запись сохранена в базе, но старый черновик не удалось удалить."); }
      setSavedStatus(duplicate || detached ? "Копия сохранена в общей базе" : "Расчёт сохранён в общей базе");
    });
  };

  const resetCalculation = () => {
    const next = { ...clone(initialCalculatorData), name: `Расчёт ${new Date().toLocaleDateString("ru-RU")}` };
    syncedData.current = next;
    setData(next);
    setRecordId(undefined);
    setSavedPayload("");
    setSavedStatus("Новый черновик");
  };
  const newCalculation = () => runOperation(async () => { await preserveCurrent(true); resetCalculation(); });

  const exportCalculation = async () => {
    if (!calculationValid) {
      setFormError(result.issues.find((issue) => issue.blocking)?.message || "Исправьте неверно заполненные числовые поля перед экспортом.");
      return;
    }
    if (result.status === "danger" && !window.confirm("Расчёт убыточный или ниже минимальной маржи. Экспортировать с предупреждением?")) return;
    await runOperation(async () => { await exportText("Экспорт расчёта", `${data.name || "расчёт"}.sbkcalc.json`, ["json"], JSON.stringify({ version: 2, data, result }, null, 2)); });
  };

  const importCalculation = async () => {
    await runOperation(async () => {
    const imported = await importText("Импорт расчёта", ["json"]);
    if (!imported) return;
      const parsed = JSON.parse(imported.content) as { data?: unknown };
      const nextData = migrateCalculatorData(parsed.data ?? parsed, true);
      await preserveCurrent(true);
      setData(nextData);
      setRecordId(undefined);
      setSavedPayload("");
      setFormError("");
      setSavedStatus("Импортирован новый черновик");
    });
  };

  return <NumberValidityContext.Provider value={reportNumberValidity}><div className="module-stack">{initialLoadError && <div className="notice error" role="alert"><span>{initialLoadError}</span><button type="button" onClick={() => setInitialRetry((value) => value + 1)}>Повторить загрузку черновика</button></div>}{!draftReady && saved.error && <div className="notice error" role="alert"><span>{saved.error}</span><button type="button" onClick={() => void saved.reload()}>Повторить загрузку расчётов</button></div>}<fieldset disabled={busy || !draftReady} aria-busy={busy || !draftReady} className={`module-stack calculator-module calculator-session calculator-${experienceMode}`}>
    <div className="calculator-mode-switch" role="group" aria-label="Уровень калькулятора"><button type="button" aria-pressed={experienceMode === "guided"} onClick={() => setExperienceMode("guided")}>Пошаговый расчёт</button><button type="button" aria-pressed={experienceMode === "expert"} onClick={() => setExperienceMode("expert")}>Экспертный режим</button></div>
    {!chatSession && <div className="module-toolbar calculator-toolbar">
      <div className="record-switcher">
        <label>Текущий расчёт
          <select disabled={saved.loading} value={recordId || ""} onChange={(event) => { if (event.target.value) void loadCalculation(event.target.value); }}>
            <option value="" disabled={Boolean(recordId)}>Черновик — {data.name}</option>
            {saved.records.map((record) => <option key={record.id} value={record.id}>{record.title}</option>)}
          </select>
        </label>
        <span className="autosave-status" role="status">{busy ? "Выполняем…" : detached ? "Сеанс редактора изменился. Ваша копия остаётся в окне без автосохранения." : workspaceAccess.editor ? savedStatus : "Локальная копия · без записи в базу"}</span>
        <details className="calculator-save-details"><summary>Состояние записи</summary><strong className="calculator-record-status">{recordId ? hasRecordChanges ? "Есть изменения, не сохранённые в базу" : "Совпадает с сохранённой записью" : "Новый расчёт · в общей базе ещё нет"}</strong></details>
      </div>
      <div className="toolbar-actions">
        <button className="secondary" type="button" onClick={newCalculation}>Новый</button>
        {detached && <button className="secondary" type="button" onClick={() => void reopenShared()}>Открыть из базы</button>}
        <button data-workspace-mutation data-workspace-managed-disabled="true" className="primary" disabled={!calculationValid || !workspaceAccess.editor || (!detached && Boolean(recordId) && !hasRecordChanges)} type="button" onClick={() => void saveCalculation(false)}>{detached ? "Сохранить как копию" : "Сохранить в базу"}</button>
        <details className="calculator-record-actions"><summary>Действия с расчётом</summary><div>
        <button className="secondary" type="button" onClick={() => void importCalculation()}>Импорт</button>
        <button className="secondary" disabled={!calculationValid} type="button" onClick={() => void exportCalculation()}>Экспорт</button>
        {recordId && !detached && <><button data-workspace-mutation data-workspace-managed-disabled="true" className="secondary" disabled={!calculationValid || !workspaceAccess.editor} type="button" onClick={() => void saveCalculation(true)}>Сохранить как копию</button><button data-workspace-mutation data-workspace-managed-disabled="true" className="secondary danger" disabled={!workspaceAccess.editor} type="button" onClick={() => setArchiving(true)}>В архив</button></>}
        {onCreateProposal && <button className="secondary" type="button" disabled={!calculationValid || busy} onClick={() => { try { const proposal = proposalFromCalculator(data, recordId, hasRecordChanges); if (result.profit < 0) setLossProposal(proposal); else onCreateProposal(proposal); } catch (reason) { setFormError(String(reason)); } }}>Создать КП</button>}
        </div></details>
      </div>
    </div>}
    {experienceMode === "guided" && <section ref={guideRef} className="surface calculator-guide" aria-label="Шаги расчёта"><nav aria-label="Этапы калькулятора">{steps.map((label, index) => <button type="button" key={label} aria-current={step === index ? "step" : undefined} onClick={() => setStep(index)}>{index + 1}. {label}</button>)}</nav><details className="calculator-step-help"><summary>Подсказка к шагу {step + 1}</summary><p>{guidance[step]}</p></details></section>}
    {!workspaceAccess.editor && <details className="calculator-viewer-note"><summary>Локальный расчёт в режиме просмотра</summary><p>Все параметры и экспорт доступны. Сохранение в общую базу и автоматическая запись черновика отключены.</p></details>}

    {!chatSession && saved.loading && <p role="status">Загружаем сохранённые расчёты…</p>}
    {!chatSession && saved.error && <div className="notice error"><strong>База недоступна.</strong><span>{saved.error}</span><button type="button" onClick={() => void saved.reload()}>Повторить загрузку</button></div>}
    {formError && <div className="notice error" role="alert"><strong>Проверьте результат действия.</strong><span>{formError}</span></div>}
    <div className="calculator-layout">
      {(experienceMode === "expert" || step < 4) && <aside className={`surface calculator-live-summary ${resultStatus}`} aria-label="Текущий итог расчёта"><div><span>Цена с НДС</span><strong>{calculationValid ? money(result.priceGross) : "Проверьте поля"}</strong></div><div><span>Прибыль</span><strong>{calculationValid ? money(result.profit) : "—"}</strong></div><div><span>Маржа</span><strong>{marginLabel}</strong></div><small>{!calculationValid ? result.issues.find((issue) => issue.blocking)?.message || "Исправьте неверно заполненные числовые поля." : resultStatus === "danger" ? gapNotice || "Убыток или маржа ниже порога" : resultStatus === "warning" ? "Маржа ниже желаемой" : "По текущим данным"}{experienceMode === "guided" && " · подробный итог на шаге 5"}</small></aside>}
      <section className="input-column" hidden={experienceMode === "guided" && step === 4}>
        <div className="surface" hidden={!visibleStep(0)}>
          <div className="surface-title"><h2>Основные параметры</h2></div>
          <div className="surface-body form-grid">
            <label className="wide">Название расчёта<input value={data.name} onChange={(event) => update("name", event.target.value)} /></label>
            <label>Себестоимость<NumberField value={data.cost} min={0} onChange={(value) => update("cost", value)} suffix="₽" /></label>
            <label>Сумма себестоимости
              <select value={data.costAmountType} onChange={(event) => update("costAmountType", event.target.value as CalculatorData["costAmountType"])}>
                <option value="without-vat">Без НДС</option><option value="with-vat">С НДС</option>
              </select>
            </label>
            <label>НДС себестоимости<VatSelect value={data.costVatRate} onChange={(value) => update("costVatRate", value)} /></label>
            <label>Налоговый режим<select value={data.costTaxRegime} onChange={(event) => update("costTaxRegime", event.target.value as CalculatorData["costTaxRegime"])}><option value="vat-payer">Плательщик НДС</option><option value="no-vat">Без НДС / УСН</option></select></label>
            <label className="checkbox-row"><input type="checkbox" checked={data.costInputVatDeductible} disabled={data.costTaxRegime === "no-vat"} onChange={(event) => update("costInputVatDeductible", event.target.checked)} /> Входной НДС принимается к вычету</label>
            <label>Режим расчёта
              <select value={data.mode} onChange={(event) => update("mode", event.target.value as CalculatorData["mode"])}>
                <option value="margin-to-price">Задаю маржу → получаю цену</option>
                <option value="price-to-margin">Задаю цену → получаю прибыль</option>
              </select>
            </label>
            {data.mode === "margin-to-price" ? <>
              <label>Целевой показатель<select value={data.targetType} onChange={(event) => update("targetType", event.target.value as CalculatorData["targetType"])}><option value="margin">Маржа</option><option value="markup">Наценка</option></select></label>
              <label>Значение<NumberField value={data.targetValue} min={-99} max={data.targetType === "margin" ? 99 : 10_000} onChange={(value) => update("targetValue", value)} suffix="%" /></label>
            </> : <>
              <label>Предлагаемая цена<NumberField value={data.proposedPrice} decimals={4} min={0} onChange={(value) => update("proposedPrice", value)} suffix="₽" /></label>
              <label>Формат цены<select value={data.priceAmountType} onChange={(event) => update("priceAmountType", event.target.value as CalculatorData["priceAmountType"])}><option value="with-vat">С НДС</option><option value="without-vat">Без НДС</option></select></label>
            </>}
            <label>НДС заказчику<VatSelect value={data.priceVatRate} onChange={(value) => update("priceVatRate", value)} /></label>
          </div>
        </div>

        <div hidden={!visibleStep(1)}><ExpensesTable data={data} setData={setData} result={result} /></div>

        <details className="surface advanced-card" hidden={!visibleStep(2)} open={experienceMode === "guided" ? true : undefined}>
          <summary>Условия сделки, агент и соисполнители</summary>
          <div className="surface-body advanced-sections">
            <label className="checkbox-row"><input type="checkbox" checked={data.hasAgent} onChange={(event) => update("hasAgent", event.target.checked)} /> Учитывать агента</label>
            {data.hasAgent && <div className="form-grid compact">
              <label>Тип комиссии<select value={data.agentType} onChange={(event) => update("agentType", event.target.value as CalculatorData["agentType"])}><option value="percent">Процент</option><option value="fixed">Фиксированная</option></select></label>
              <label>Комиссия<NumberField value={data.agentValue} min={0} onChange={(value) => update("agentValue", value)} suffix={data.agentType === "percent" ? "%" : "₽"} /></label>
              {data.agentType === "percent" && <label>База<select value={data.agentPercentBase} onChange={(event) => update("agentPercentBase", event.target.value as CalculatorData["agentPercentBase"])}><option value="net">Цена без НДС</option><option value="gross">Цена с НДС</option></select></label>}
              <label>Налоговый режим агента<select value={data.agentTaxRegime} onChange={(event) => update("agentTaxRegime", event.target.value as CalculatorData["agentTaxRegime"])}><option value="no-vat">Без НДС / УСН</option><option value="vat-payer">Плательщик НДС</option></select></label>
              <label>Формат комиссии<select value={data.agentAmountType} onChange={(event) => update("agentAmountType", event.target.value as CalculatorData["agentAmountType"])}><option value="without-vat">Без НДС</option><option value="with-vat">С НДС</option></select></label>
              {data.agentTaxRegime === "vat-payer" && <><label>НДС агента<VatSelect value={data.agentVatRate} onChange={(value) => update("agentVatRate", value)} /></label><label className="checkbox-row"><input type="checkbox" checked={data.agentInputVatDeductible} onChange={(event) => update("agentInputVatDeductible", event.target.checked)} /> Входной НДС к вычету</label></>}
            </div>}
            <Subcontractors items={data.subcontractors} onChange={(items) => update("subcontractors", items)} />
            <label className="checkbox-row"><input type="checkbox" checked={data.currencyComponentEnabled} onChange={(event) => update("currencyComponentEnabled", event.target.checked)} /> Учитывать валютную составляющую по фиксированному курсу</label>
            {data.currencyComponentEnabled && <div className="form-grid compact"><label>Валюта<select value={data.foreignCurrency} onChange={(event) => update("foreignCurrency", event.target.value as CalculatorData["foreignCurrency"])}><option>USD</option><option>EUR</option><option>CNY</option></select></label><label>Сумма<NumberField value={data.foreignAmount} min={0} onChange={(value) => update("foreignAmount", value)} suffix={data.foreignCurrency} /></label><label>Курс к рублю<NumberField value={data.exchangeRate} min={0.0001} onChange={(value) => update("exchangeRate", value)} suffix="₽ за ед." /></label><div className="metric-inline"><span>В затратах</span><strong>{money(data.foreignAmount * data.exchangeRate)}</strong></div></div>}
            <label className="checkbox-row"><input type="checkbox" checked={data.financingEnabled} onChange={(event) => update("financingEnabled", event.target.checked)} /> Учитывать стоимость финансирования и гарантий</label>
            {data.financingEnabled && <div className="form-grid compact">
              {!activeSchedule(data) && <><label>Аванс<NumberField value={data.advancePercent} min={0} max={100} onChange={(value) => update("advancePercent", value)} suffix="%" /></label>
              <label>Отсрочка<NumberField value={data.paymentDelayDays} min={0} max={3650} onChange={(value) => update("paymentDelayDays", value)} suffix="дней" /></label></>}
              <label>Ставка финансирования<NumberField value={data.annualFinancingRate} min={0} max={1000} onChange={(value) => update("annualFinancingRate", value)} suffix="%" /></label>
              <label>Период ставки<select value={data.financingRatePeriod} onChange={(event) => update("financingRatePeriod", event.target.value as CalculatorData["financingRatePeriod"])}><option value="annual">в год</option><option value="monthly">в месяц</option></select></label>
              <label className="checkbox-row"><input type="checkbox" checked={data.factoringEnabled} onChange={(event) => update("factoringEnabled", event.target.checked)} /> Факторинг / ранняя выплата</label>
              {data.factoringEnabled && <label>Комиссия факторинга<NumberField value={data.factoringCommissionPercent} min={0} max={100} onChange={(value) => update("factoringCommissionPercent", value)} suffix="%" /></label>}
              <label>Гарантия заявки<NumberField value={data.bidGuaranteeCost} min={0} onChange={(value) => update("bidGuaranteeCost", value)} suffix="₽" /></label>
              <label>Гарантия исполнения<NumberField value={data.performanceGuaranteeCost} min={0} onChange={(value) => update("performanceGuaranteeCost", value)} suffix="₽" /></label>
              <label>Гарантия аванса<NumberField value={data.advanceGuaranteeCost} min={0} onChange={(value) => update("advanceGuaranteeCost", value)} suffix="₽" /></label>
              <label>Резерв роста стоимости<NumberField value={data.costGrowthReservePercent} min={0} max={100} onChange={(value) => update("costGrowthReservePercent", value)} suffix="%" /><small>База с валютной частью · {money(result.financing.reserveBase)}</small></label>
            </div>}
            {data.financingEnabled && <PaymentStages data={data} setData={setData} result={result} />}
          </div>
        </details>

        <details className="surface advanced-card" hidden={!visibleStep(3)} open={experienceMode === "guided" ? true : undefined}>
          <summary>Конкуренты и пороги</summary>
          <div className="surface-body advanced-sections">
            <label>База сравнения цен<select value={data.comparisonBasis} onChange={(event) => update("comparisonBasis", event.target.value as CalculatorData["comparisonBasis"])}><option value="gross">Полная цена договора с НДС</option><option value="net">Цена без НДС</option><option value="adjusted">Приведённая цена по корректировке</option></select></label>
            <Competitors items={data.competitors} onChange={(items) => update("competitors", items)} />
            <div className="form-grid compact"><label>Минимальная маржа<NumberField value={data.minMargin} min={-99} max={99} onChange={(value) => update("minMargin", value)} suffix="%" /></label><label>Зона предупреждения<NumberField value={data.warningMargin} min={data.minMargin} max={99} onChange={(value) => update("warningMargin", value)} suffix="%" /></label></div>
            <div className="notice"><strong>Зоны результата</strong><span>Красная — убыток, ошибка или маржа ниже минимальной; жёлтая — между минимальной и зоной предупреждения; зелёная — не ниже зоны предупреждения.</span></div>
            <label>Комментарий<textarea rows={3} value={data.notes} onChange={(event) => update("notes", event.target.value)} /></label>
          </div>
        </details>
      </section>

      <section className="result-column" hidden={experienceMode === "guided" && step < 4}>
        <div className={`surface result-panel ${resultStatus}`}>
          <div className="surface-title"><h2>Результат</h2><span className={`status ${resultStatus}`}>{!calculationValid ? "! Исправьте исходные данные" : resultStatus === "success" ? "✓ Расчёт устойчив" : resultStatus === "warning" ? "⚠ Низкая маржа" : "! Убыточно или ниже порога"}</span></div>
          <div className="surface-body">
            <span className="eyebrow">Цена для заказчика с НДС</span>
            <strong className="hero-number">{calculationValid ? money(result.priceGross) : "Расчёт невозможен"}</strong>
            {gapNotice && <p className="notice warning">{gapNotice}</p>}
            <div className="metric-grid">
              <div><span>Прибыль</span><strong>{money(result.profit)}</strong></div>
              <div><span>Маржа</span><strong>{marginLabel}</strong></div>
              <div><span>Без НДС</span><strong>{money(result.priceNet)}</strong></div>
              <div><span>Наценка на полные затраты</span><strong>{percent(result.markup)}</strong></div>
              <div><span>Выходной НДС</span><strong>{money(result.outputVat)}</strong></div>
              <div><span>Входной НДС к вычету</span><strong>{money(result.inputVatDeductible)}</strong></div>
              <div><span>НДС к уплате</span><strong>{money(result.vatPayable)}</strong></div>
              <div><span>Прямые затраты</span><strong>{money(result.directCosts)}</strong></div>
              <div><span>Доп. расходы</span><strong>{money(result.additionalCosts)}</strong></div>
              <div><span>Агентская комиссия</span><strong>{money(result.agentCommission)}</strong></div>
              <div><span>Финансирование</span><strong>{money(result.financingCost)}</strong></div>
              <div><span>Валютная составляющая</span><strong>{money(result.currencyCost)}</strong></div>
              <div><span>Полные затраты</span><strong>{money(result.fullCosts)}</strong></div>
              <div><span>Рентабельность полных затрат</span><strong>{percent(result.profitability)}</strong></div>
            </div>
            {data.financingEnabled && <FinancingSummary data={data} result={result} />}
            <details className="formula-details"><summary>Как получены цена и прибыль</summary><div><span>Полные затраты = прямые {money(result.directCosts)} + валюта {money(result.currencyCost)} + дополнительные {money(result.additionalCosts)} + агент {money(result.agentCommission)} + финансирование {money(result.financingCost)}</span><strong>{money(result.fullCosts)}</strong><span>Прибыль = цена без НДС {money(result.priceNet)} − полные затраты {money(result.fullCosts)}</span><strong>{money(result.profit)}</strong><span>Маржа = прибыль ÷ цена без НДС; наценка = прибыль ÷ полные затраты</span><strong>{marginLabel} / {percent(result.markup)}</strong>{result.expenseResults.map((expense) => <small key={expense.id}>{expense.name}: {expense.explanation}{expense.baseAmount != null && ` · ${money(expense.baseAmount)}`} → {money(expense.effectiveCost)}</small>)}</div></details>
            {!calculationValid && <div className="notice error"><strong>Цена не рассчитана.</strong><span>{result.issues.find((issue) => issue.blocking)?.message || "Исправьте неверно заполненные числовые поля."}</span></div>}
            {calculationValid && result.status === "danger" && <div className="notice warning"><strong>Проверьте цену.</strong><span>Расчёт убыточный или находится ниже установленного порога.</span></div>}
            {recommendation && !recommendation.valid && <div className="notice error"><strong>Рекомендация недоступна.</strong><span>{recommendation.issue?.message}</span></div>}
            {recommendation?.valid && <div className="recommendation-card"><span>Рекомендованная цена с НДС</span><strong>{money(recommendation.priceGross)}</strong><small>База: {recommendation.basisLabel}. Ближайшее сравнимое предложение: {money(recommendation.lowestCompetitor)}. {recommendation.limitedByMargin ? `Ниже опускаться рискованно: защита маржи ${percent(data.minMargin)}.` : `Шаг ниже конкурента; расчётная маржа ${percent(recommendation.margin)}.`}</small><button className="secondary" type="button" onClick={() => setData((current) => ({ ...current, mode: "price-to-margin", proposedPrice: recommendation.priceGross, priceAmountType: "with-vat" }))}>Применить рекомендацию</button></div>}
          </div>
        </div>
        <CalculatorCharts data={data} result={result} valid={calculationValid} scenarios={scenarios} active={activeChart} onActive={setActiveChart} />
      </section>
    </div>
    {experienceMode === "guided" && <div className="calculator-step-actions"><button type="button" className="secondary" disabled={step === 0} onClick={() => setStep((value) => value - 1)}>Назад</button><span>{step + 1} из {steps.length}</span>{step < 4 ? <button type="button" className="primary" disabled={invalidNumberFields.size > 0} onClick={() => setStep((value) => value + 1)}>{step === 3 ? "Получить итог" : "Далее"}</button> : <button type="button" className="primary" disabled={!calculationValid} onClick={() => void exportCalculation()}>Экспортировать результат</button>}</div>}
    {chatSession && <div className="dialog-actions chat-calculation-actions">
      <span className="help-text">{calculationValid ? "Результат появится в поле сообщения. Отправьте его после проверки." : "Исправьте ошибки в расчёте перед возвратом в чат."}</span>
      <button className="primary" type="button" disabled={!calculationValid || busy}
        onClick={() => void runOperation(() => chatSession.onReturn(result, data.priceVatRate))}>
        Вставить результат в чат
      </button>
    </div>}
    {archiving && !detached && workspaceAccess.editor && <ConfirmDialog title="Переместить расчёт в архив?" message={`В архив будет перенесена сохранённая запись «${data.name}». ${hasRecordChanges ? "Изменения текущего черновика в неё не войдут. " : ""}Запись можно восстановить в разделе «Архив».`} confirmLabel="В архив" onClose={() => setArchiving(false)} onConfirm={async () => { if (!workspaceAccess.editor || !recordId || currentAccess.current !== editorSession) throw new Error("Требуется режим редактора"); await saved.archive(recordId); setArchiving(false); resetCalculation(); }} />}
    {active && lossProposal && <Dialog title="Цена ниже рассчитанных затрат" onClose={() => setLossProposal(null)} width="520px"><div className="dialog-body"><p>Расчёт показывает убыток. Перенести эту цену в черновик КП? Ничего не отправляется заказчику; состав и цену ещё можно изменить.</p></div><footer className="dialog-actions"><button className="secondary" type="button" onClick={() => setLossProposal(null)}>Вернуться к расчёту</button><button className="primary" type="button" onClick={() => { const proposal = lossProposal; setLossProposal(null); onCreateProposal?.(proposal); }}>Создать черновик с этой ценой</button></footer></Dialog>}
  </fieldset></div></NumberValidityContext.Provider>;
}

function VatSelect({ value, onChange }: { value: VatRate; onChange: (value: VatRate) => void }) {
  return <select value={value} onChange={(event) => onChange(Number(event.target.value) as VatRate)}>{[0, 5, 7, 10, 11, 20, 22].map((rate) => <option key={rate} value={rate}>{rate === 0 ? "Без НДС" : `${rate}%`}</option>)}</select>;
}

function ExpensesTable({ data, setData, result }: { data: CalculatorData; setData: Dispatch<SetStateAction<CalculatorData>>; result: ReturnType<typeof calculate> }) {
  const updateExpense = (id: string, patch: Partial<Expense>) => setData((current) => ({ ...current, expenses: current.expenses.map((item) => item.id === id ? { ...item, ...patch } : item) }));
  const addTemplate = (template: "logistics" | "guarantee" | "insurance" | "platform" | "unexpected" | "empty") => {
    const templates: Record<typeof template, Partial<Expense>> = {
      logistics: { name: "Логистика", category: "Логистика", type: "fixed", value: 0 },
      guarantee: { name: "Банковская гарантия", category: "Финансы", type: "percent", value: 2, percentBase: "contract-price" },
      insurance: { name: "Страхование", category: "Финансы", type: "percent", value: 1, percentBase: "contract-price" },
      platform: { name: "Комиссия площадки", category: "Комиссии", type: "percent", value: 1, percentBase: "contract-price" },
      unexpected: { name: "Непредвиденные расходы", category: "Резерв", type: "percent", value: 3, percentBase: "cost" },
      empty: {},
    };
    setData((current) => ({ ...current, expenses: [...current.expenses, { ...newExpense(), ...templates[template] }] }));
  };
  return <div className="surface">
    <div className="surface-title"><h2>Дополнительные расходы</h2><select aria-label="Добавить расход" defaultValue="" onChange={(event) => { if (event.target.value) addTemplate(event.target.value as Parameters<typeof addTemplate>[0]); event.target.value = ""; }}><option value="">+ Добавить расход</option><option value="logistics">Логистика</option><option value="guarantee">Банковская гарантия</option><option value="insurance">Страхование</option><option value="platform">Комиссия площадки</option><option value="unexpected">Непредвиденные</option><option value="empty">Пустая строка</option></select></div>
    <div className="surface-body expense-table-wrap"><table className="expense-table"><thead><tr><th>Вкл.</th><th>Название и категория</th><th>Тип и база</th><th>Значение</th><th>Сумма</th><th aria-label="Действия" /></tr></thead><tbody>
      {data.expenses.map((expense) => {
        const calculated = result.expenseResults.find((item) => item.id === expense.id);
        return <tr key={expense.id}><td><input aria-label={`Учитывать ${expense.name}`} type="checkbox" checked={expense.enabled} onChange={(event) => updateExpense(expense.id, { enabled: event.target.checked })} /></td><td><input aria-label="Название расхода" value={expense.name} onChange={(event) => updateExpense(expense.id, { name: event.target.value })} /><input aria-label="Категория расхода" className="sub-input" value={expense.category} onChange={(event) => updateExpense(expense.id, { category: event.target.value })} /></td><td><select value={expense.type} onChange={(event) => updateExpense(expense.id, { type: event.target.value as Expense["type"] })}><option value="fixed">Сумма</option><option value="percent">Процент</option></select>{expense.type === "percent" && <><select value={expense.percentBase} onChange={(event) => updateExpense(expense.id, { percentBase: event.target.value as Expense["percentBase"] })}><option value="cost">прямые затраты без валютной части</option><option value="contract-price">от цены контракта</option><option value="custom">от своей базы</option></select>{expense.percentBase === "contract-price" && <select aria-label="Формат базы цены" value={expense.percentPriceBase} onChange={(event) => updateExpense(expense.id, { percentPriceBase: event.target.value as Expense["percentPriceBase"] })}><option value="net">цена без НДС</option><option value="gross">цена с НДС</option></select>}</>}</td><td><NumberField value={expense.value} min={0} onChange={(value) => updateExpense(expense.id, { value })} suffix={expense.type === "percent" ? "%" : "₽"} />{expense.type === "percent" && expense.percentBase === "custom" && <NumberField value={expense.customBase || 0} min={0} onChange={(value) => updateExpense(expense.id, { customBase: value })} suffix="₽ база" />}<select aria-label="Налоговый режим расхода" value={expense.taxRegime} onChange={(event) => updateExpense(expense.id, { taxRegime: event.target.value as Expense["taxRegime"] })}><option value="no-vat">без НДС / УСН</option><option value="vat-payer">плательщик НДС</option></select>{expense.taxRegime === "vat-payer" && <><VatSelect value={expense.vatRate} onChange={(value) => updateExpense(expense.id, { vatRate: value })} /><label className="checkbox-row"><input type="checkbox" checked={expense.inputVatDeductible} onChange={(event) => updateExpense(expense.id, { inputVatDeductible: event.target.checked })} /> к вычету</label></>}</td><td><strong>{money(calculated?.effectiveCost || 0)}</strong><small>{calculated?.explanation}{calculated?.baseAmount != null && ` · ${money(calculated.baseAmount)}`}</small></td><td><div className="row-actions"><button className="icon-button" type="button" title="Дублировать" onClick={() => setData((current) => ({ ...current, expenses: [...current.expenses, { ...expense, id: crypto.randomUUID(), name: `${expense.name} — копия` }] }))}>⧉</button><button className="icon-button danger" type="button" title="Удалить" onClick={() => setData((current) => ({ ...current, expenses: current.expenses.filter((item) => item.id !== expense.id) }))}>×</button></div></td></tr>;
      })}
    </tbody></table><div className="total-row"><span>Всего дополнительных расходов</span><strong>{money(result.expensesTotal)}</strong></div></div>
  </div>;
}

export function FinancingSummary({ data, result }: { data: CalculatorData; result: CalculationResult }) {
  const {financing} = result;
  return <details className="formula-details">
    <summary>Финансирование и гарантии · {money(financing.total)}</summary>
    <div>
      {financing.stages.map(stage=><small key={stage.id}>
        <strong>{stage.name}</strong> · {stage.kind === "advance" ? "аванс" : stage.kind === "payment" ? "платёж" : "тип не указан"}
        <br/>База {money(stage.base)} · {stage.sharePercent}% цены с НДС
        <br/>Проценты {stage.charges.interest
          ? `${financing.rate}% × ${stage.delayDays} дн. / ${financing.period} дн. = ${money(stage.interest)}`
          : "не начисляются"}
        <br/>Комиссия {stage.charges.commission && data.factoringEnabled
          ? `${financing.commissionRate}% = ${money(stage.commission)}`
          : "не начисляется"}
      </small>)}
      <span>Проценты {money(financing.interest)} · Комиссия {money(financing.commission)}</span>
      <span>Гарантии {money(financing.guarantees)}</span>
      <span>Резерв {data.costGrowthReservePercent}% от {money(financing.reserveBase)} с учётом валютной части · {money(financing.reserve)}</span>
    </div>
  </details>;
}

export function PaymentStages({ data, setData, result }: { data: CalculatorData; setData: Dispatch<SetStateAction<CalculatorData>>; result: CalculationResult }) {
  const update = (id: string, patch: Partial<CalculatorData["paymentStages"][number]>) => setData((current) => ({ ...current, paymentStages: current.paymentStages.map((stage) => stage.id === id ? { ...stage, ...patch } : stage) }));
  const total = data.paymentStages.reduce((sum, stage) => sum + stage.sharePercent, 0);
  return <div className="repeatable-block">
    <div className="inline-heading">
      <div>
        <h3>График платежей</h3>
        <p>{activeSchedule(data) ? `Сумма долей ${Number(total.toFixed(9)).toLocaleString("ru-RU",{maximumFractionDigits:9})}%. Укажите все платежи, включая аванс.` : "Без графика проценты и комиссия начисляются на остаток после аванса."}</p>
      </div>
      <button className="secondary small" type="button" onClick={() => setData((current) => ({
        ...current, paymentStages: [...current.paymentStages, { id: crypto.randomUUID(), name: `Этап ${current.paymentStages.length + 1}`,
          kind:"payment", sharePercent: 0, delayDays: 0, plannedDate: "" }],
      }))}>Добавить этап</button>
    </div>
    {result.issues.filter(issue=>issue.field==="paymentStages").map(issue=>
      <div className={`notice ${issue.blocking ? "error" : "warning"}`} role={issue.blocking?"alert":"status"} key={issue.message}>{issue.message}</div>)}
    {data.paymentStages.map(stage => {
      const charges = stageCharges(stage);
      return <div className="payment-stage-row" key={stage.id}>
        <input aria-label="Название этапа" value={stage.name} onChange={(event) => update(stage.id, { name: event.target.value })} />
        <label>Тип платежа<select value={stage.kind ?? ""} onChange={event=>update(stage.id,{
            kind:event.target.value==="advance" ? "advance" : "payment", chargeInterest:undefined, chargeCommission:undefined,
          })}>
          {!stage.kind && <option value="" disabled>Уточните тип</option>}
          <option value="advance">Аванс</option><option value="payment">Платёж</option>
        </select></label>
        <label>Доля, %<NumberField value={stage.sharePercent} min={0} max={100} onChange={value => update(stage.id, { sharePercent:value })} /></label>
        <label>Отсрочка, дней<NumberField value={stage.delayDays} min={0} max={3650} onChange={value => update(stage.id, { delayDays:value })} /></label>
        <label>Плановая дата<input type="date" value={stage.plannedDate} onChange={event => update(stage.id, { plannedDate:event.target.value })} /></label>
        <label className="checkbox-row"><input type="checkbox" checked={charges.interest}
          onChange={event=>update(stage.id,{chargeInterest:event.target.checked})} />Начислять проценты</label>
        {data.factoringEnabled && <label className="checkbox-row"><input type="checkbox" checked={charges.commission}
          onChange={event=>update(stage.id,{chargeCommission:event.target.checked})} />Начислять комиссию</label>}
        <button className="icon-button danger" type="button" aria-label={`Удалить этап ${stage.name}`}
          onClick={() => setData(current => ({ ...current, paymentStages: current.paymentStages.filter(item => item.id !== stage.id) }))}>×</button>
      </div>;
    })}
  </div>;
}

function Subcontractors({ items, onChange }: { items: Subcontractor[]; onChange: (items: Subcontractor[]) => void }) {
  const update = (id: string, patch: Partial<Subcontractor>) => onChange(items.map((item) => item.id === id ? { ...item, ...patch } : item));
  const add = () => onChange([...items, {
    id: crypto.randomUUID(), name: `Соисполнитель ${items.length + 1}`, amount: 0,
    vatRate: 22, amountType: "with-vat", taxRegime: "vat-payer",
    inputVatDeductible: true, includeInTotalCost: true,
  }]);
  return <div className="repeatable-block"><div className="inline-heading"><h3>Соисполнители</h3><button className="secondary small" type="button" onClick={add}>+ Добавить</button></div>{items.length === 0 ? <p className="muted">Не используются.</p> : items.map((item) => <div className="repeatable-row" key={item.id}><input aria-label="Название соисполнителя" value={item.name} onChange={(event) => update(item.id, { name: event.target.value })} /><NumberField value={item.amount} min={0} onChange={(value) => update(item.id, { amount: value })} suffix="₽" /><select aria-label="Налоговый режим" value={item.taxRegime} onChange={(event) => update(item.id, { taxRegime: event.target.value as Subcontractor["taxRegime"] })}><option value="vat-payer">плательщик НДС</option><option value="no-vat">без НДС / УСН</option></select>{item.taxRegime === "vat-payer" && <VatSelect value={item.vatRate} onChange={(value) => update(item.id, { vatRate: value })} />}<select aria-label="Формат суммы" value={item.amountType} onChange={(event) => update(item.id, { amountType: event.target.value as Subcontractor["amountType"] })}><option value="with-vat">с НДС</option><option value="without-vat">без НДС</option></select>{item.taxRegime === "vat-payer" && <label className="checkbox-row"><input type="checkbox" checked={item.inputVatDeductible} onChange={(event) => update(item.id, { inputVatDeductible: event.target.checked })} /> НДС к вычету</label>}<button className="icon-button danger" type="button" onClick={() => onChange(items.filter((current) => current.id !== item.id))}>×</button></div>)}</div>;
}

function Competitors({ items, onChange }: { items: Competitor[]; onChange: (items: Competitor[]) => void }) {
  const update = (id: string, patch: Partial<Competitor>) => onChange(items.map((item) => item.id === id ? { ...item, ...patch } : item));
  const add = () => onChange([...items, {
    id: crypto.randomUUID(), name: `Конкурент ${items.length + 1}`, price: 0,
    vatRate: 22, amountType: "with-vat", taxRegime: "vat-payer", adjustmentPercent: 0,
  }]);
  return <div className="repeatable-block"><div className="inline-heading"><h3>Конкуренты</h3><button className="secondary small" type="button" onClick={add}>+ Добавить</button></div>{items.length === 0 ? <p className="muted">Добавьте цены для сравнительного графика.</p> : items.map((item) => <div className="repeatable-row" key={item.id}><input aria-label="Название конкурента" value={item.name} onChange={(event) => update(item.id, { name: event.target.value })} /><NumberField value={item.price} min={0} onChange={(value) => update(item.id, { price: value })} suffix="₽" /><select aria-label="Налоговый режим конкурента" value={item.taxRegime} onChange={(event) => update(item.id, { taxRegime: event.target.value as Competitor["taxRegime"] })}><option value="vat-payer">плательщик НДС</option><option value="no-vat">без НДС / УСН</option></select>{item.taxRegime === "vat-payer" && <VatSelect value={item.vatRate} onChange={(value) => update(item.id, { vatRate: value })} />}<select aria-label="Формат цены" value={item.amountType} onChange={(event) => update(item.id, { amountType: event.target.value as Competitor["amountType"] })}><option value="with-vat">с НДС</option><option value="without-vat">без НДС</option></select><label>Корректировка<NumberField value={item.adjustmentPercent} min={-99} max={1000} onChange={(value) => update(item.id, { adjustmentPercent: value })} suffix="%" /></label><button className="icon-button danger" type="button" onClick={() => onChange(items.filter((current) => current.id !== item.id))}>×</button></div>)}</div>;
}

export function CalculatorCharts({ data, result, valid = result.valid, scenarios, active, onActive }: { data: CalculatorData; result: ReturnType<typeof calculate>; valid?: boolean; scenarios: ReturnType<typeof priceScenarios>; active: "structure" | "scenario" | "competitors"; onActive: (value: "structure" | "scenario" | "competitors") => void }) {
  if (!valid || !result.valid) {
    return <div className="surface chart-panel"><div className="surface-title"><h2>Графики расчёта</h2></div><div className="surface-body" role="status"><strong>Исправьте исходные данные</strong><p>{result.issues.find((issue) => issue.blocking)?.message || "Проверьте неверно заполненные числовые поля."}</p><p>Графики и пояснения появятся после корректного расчёта цены.</p></div></div>;
  }
  const loss = result.profit < 0;
  const cost = result.directCosts + result.currencyCost;
  const other = result.additionalCosts + result.agentCommission + result.financingCost;
  // A loss is the uncovered part of costs. Adding it to costs again would
  // double-count the shortfall and overstate the width of the stacked bar.
  const structure = loss ? [
    { label: "Цена без НДС", value: result.priceNet, className: "cost" },
    { label: "Убыток", value: -result.profit, className: "loss" },
  ] : [
    { label: "Себестоимость", value: cost, className: "cost" },
    { label: "Прочие расходы", value: other, className: "expense" },
    { label: "Прибыль", value: result.profit, className: "profit" },
  ];
  const basis = loss ? result.fullCosts : result.priceNet;
  const chartMoney = (value: number) => value.toLocaleString("ru-RU", { maximumFractionDigits: 2 }) + " ₽";
  const perHundred = (value: number) => chartMoney(value / result.priceNet * 100);
  const maxProfit = Math.max(...scenarios.map((item) => item.profit), 1);
  const minProfit = Math.min(...scenarios.map((item) => item.profit), 0);
  const y = (value: number) => 150 - ((value - minProfit) / Math.max(1, maxProfit - minProfit)) * 120;
  const points = scenarios.map((item, index) => `${45 + index * (450 / (scenarios.length - 1))},${y(item.profit)}`).join(" ");
  return <div className="surface chart-panel"><div className="chart-tabs"><button className={active === "structure" ? "active" : ""} type="button" onClick={() => onActive("structure")}>Структура</button><button className={active === "scenario" ? "active" : ""} type="button" onClick={() => onActive("scenario")}>Цена и прибыль</button><button className={active === "competitors" ? "active" : ""} type="button" disabled={data.competitors.length === 0} onClick={() => onActive("competitors")}>Конкуренты</button></div><div className="surface-body">
    {active === "structure" && <>
      <div className="stacked-bar">{structure.map((item) => <span key={item.label} className={item.className} title={`${item.label}: ${chartMoney(item.value)}`} style={{ width: `${basis > 0 ? item.value / basis * 100 : 0}%` }} />)}</div>
      <div className="chart-legend">{structure.map((item) => <span key={item.label}><i className={`${item.className}-dot`} />{item.label}: {chartMoney(item.value)}</span>)}</div>
      <p className="chart-summary">{!result.priceNet
        ? `Цена равна нулю. Полные затраты — ${chartMoney(result.fullCosts)}.`
        : loss
          ? `На каждые 100 ₽ цены без НДС приходится ${perHundred(result.fullCosts)} затрат. Убыток — ${perHundred(-result.profit)} на каждые 100 ₽.`
          : `Из каждых 100 ₽ цены без НДС ${perHundred(cost)} покрывают себестоимость, ${perHundred(other)} — прочие расходы, ${perHundred(result.profit)} остаются прибылью.`}
        {result.agentCommission > 0 && ` В затраты включена агентская комиссия ${chartMoney(result.agentCommission)}.`}
      </p>
    </>}
    {active === "scenario" && <><svg className="line-chart" viewBox="0 0 540 190" role="img" aria-label="Зависимость прибыли от предлагаемой цены"><line x1="45" y1="150" x2="505" y2="150" /><line x1="45" y1="20" x2="45" y2="150" /><polyline points={points} />{scenarios.map((item, index) => <circle key={item.price} cx={45 + index * (450 / (scenarios.length - 1))} cy={y(item.profit)} r={index === Math.floor(scenarios.length / 2) ? 6 : 3}><title>{`${money(item.price)} · прибыль ${money(item.profit)} · маржа ${percent(item.margin)}`}</title></circle>)}</svg><p className="chart-summary">При текущей цене прибыль составляет {money(result.profit)}, маржа — {percent(result.margin)}. Наведите на точки для сравнения сценариев ±20%.</p></>}
    {active === "competitors" && <div className="competitor-chart">{[...data.competitors.map((item) => ({ name: item.name, value: competitorComparablePrice(item, data.comparisonBasis) })), { name: "Наше предложение", value: data.comparisonBasis === "net" ? result.priceNet : result.priceGross }].sort((a, b) => b.value - a.value).map((item, _index, rows) => <div className="competitor-bar" key={item.name}><span>{item.name}</span><div><i style={{ width: `${item.value / Math.max(...rows.map((row) => row.value), 1) * 100}%` }} /></div><strong>{money(item.value)}</strong></div>)}</div>}
  </div></div>;
}
