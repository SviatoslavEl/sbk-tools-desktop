import { MAX_AMOUNT, amountIssue } from "../calculator/amount";
import { useContext, useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { Dialog } from "../../components/Dialog";
import { GroupedNumberInput } from "../../components/GroupedNumberInput";
import { networkAccessIsPaused, useNetworkAccess } from "../../lib/networkDiagnostics";
import { chooseOpenPath } from "../../lib/files";
import { Calculator } from "../calculator/Calculator";
import { vatRates, type CalculatorData } from "../calculator/types";
import { scannerSourceExtensions, scannerSourceType } from "../scanner/scannerSource";
import { GlobalSearch } from "../search/GlobalSearch";
import type { ChatExchange, ChatFileReference } from "./chatModel";
import {
  ChatToolContext, chatScannerFiles, calculatorInput, chatCalculationValues,
  calculationMessage, parseRegistryRequest, searchFromChat, type RegistryRequest, type ChatCalculatorValues, type ChatScan,
} from "./chatToolBridge";

export interface ChatToolActionsHandle { open: (id: string, request?: RegistryRequest) => void; }
interface Props {
  ref: Ref<ChatToolActionsHandle>;
  threadId: string;
  exchanges: readonly ChatExchange[];
  text: string;
  files: readonly ChatFileReference[];
  disabled: boolean;
  onOpenTool: (id: string) => void;
  onReturn: (threadId: string, text: string) => Promise<void>;
  onReturnFile: ChatScan["onReturnFile"];
}

type Selection =
  | { kind: "calculator"; messages: string[] }
  | { kind: "scanner"; files: ChatFileReference[] }
  | { kind: "search"; request: RegistryRequest };

export function ChatToolActions(props: Props) {
  const context = useContext(ChatToolContext);
  const network = useNetworkAccess();
  const [dialog, setDialog] = useState<(Selection & { threadId: string })>();
  const fileReceiver = useRef<ChatScan["onReturnFile"] | null>(null);
  useEffect(() => {
    fileReceiver.current = props.onReturnFile;
    return () => { fileReceiver.current = null; };
  }, [props.onReturnFile]);
  useImperativeHandle(props.ref, () => ({
    open(id, request) {
      const { threadId, text, exchanges } = props;
      if (props.disabled) return;
      if (!context) { props.onOpenTool(id); return; }
      if (id === "calculator") {
        setDialog({ kind: "calculator", threadId, messages: [...exchanges.map((entry) => entry.question), text].filter((value) => value.trim()) });
      } else if (id === "scanner") {
        setDialog({ kind: "scanner", threadId, files: chatScannerFiles(props.files, exchanges) });
      } else if (id === "search") {
        const source = text.trim() || exchanges[exchanges.length - 1]?.question || "";
        setDialog({ kind: "search", threadId, request: request ?? parseRegistryRequest(source) ?? {
          query: searchFromChat(source), tool: "all", field: "all",
        } });
      } else props.onOpenTool(id);
    },
  }));
  if (!dialog || !context) return null;
  const close = () => setDialog(undefined);
  const openRegular = () => { close(); props.onOpenTool(dialog.kind); };
  const returnText = async (value: string) => {
    if (props.disabled || props.threadId !== dialog.threadId) throw new Error("Вернитесь в исходный чат и повторите действие.");
    await props.onReturn(dialog.threadId, value);
  };
  if (dialog.kind !== "calculator" && network.phase !== "connected") {
    return <Dialog title="Рабочая папка недоступна" width="460px" onClose={close}>
      <div className="dialog-body">Возобновите связь с общей папкой, чтобы работать с файлами и реестрами.</div>
    </Dialog>;
  }
  if (dialog.kind === "search") return <GlobalSearch initialRequest={dialog.request} onClose={close}
    onNavigate={context.openRecord} onUseExcerpt={returnText} />;
  if (dialog.kind === "calculator") return <ChatCalculator messages={dialog.messages} onClose={close} onOpenRegular={openRegular}
    onUseCalculation={async (message) => { await returnText(message); close(); }} />;
  return <ScannerSelection files={dialog.files} onClose={close} onOpenRegular={openRegular}
    onSelect={(inputPath, expectedSha256) => {
      if (props.disabled || networkAccessIsPaused()) throw new Error("Проверьте доступ к файлам и повторите действие.");
      context.openScanner({
        threadId: dialog.threadId, inputPath, expectedSha256,
        onReturnFile: async (target, file) => {
          if (!fileReceiver.current || networkAccessIsPaused()) throw new Error("Восстановите подключение в окне ИИ и повторите.");
          await fileReceiver.current(target, file);
        },
      });
      close();
    }} />;
}

function ScannerSelection({ files, onClose, onOpenRegular, onSelect }: {
  files: readonly ChatFileReference[];
  onClose: () => void;
  onOpenRegular: () => void;
  onSelect: (path: string, expectedSha256?: string) => void;
}) {
  const [error, setError] = useState("");
  const [choosing, setChoosing] = useState(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const select = async (file?: ChatFileReference) => {
    if (choosing) return;
    setChoosing(true);
    setError("");
    try {
      const path = file?.path || await chooseOpenPath("Документ для сканера", scannerSourceExtensions);
      if (!mounted.current || !path) return;
      if (!scannerSourceType(path)) throw new Error("Сканер открывает PDF, DOCX, JPEG и PNG.");
      onSelect(path, file?.sha256);
    } catch (reason) { if (mounted.current) setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { if (mounted.current) setChoosing(false); }
  };
  return <Dialog title="Передать документ в сканер" onClose={onClose} closeDisabled={choosing} width="530px"
    description="После сохранения PDF с распознанным текстом вы сможете вернуть его в этот чат.">
    <div className="dialog-body chat-scanner-files">
      {files.length ? files.map((file) => <button key={file.path} className="secondary" type="button" disabled={choosing}
        onClick={() => void select(file)}><strong>{file.name}</strong><small>{file.path}</small></button>)
        : <p>В чате нет доступных исходников. Выберите PDF, DOCX, JPEG или PNG.</p>}
      <button className={files.length ? "secondary" : "primary"} type="button" disabled={choosing} onClick={() => void select()}>Выбрать файл на компьютере</button>
      {error && <p className="notice error" role="alert">{error}</p>}
    </div>
    <footer className="dialog-actions">
      <button type="button" disabled={choosing} className="secondary" onClick={onOpenRegular}>Просто открыть сканер</button>
    </footer>
  </Dialog>;
}

export function ChatCalculator({ messages, onClose, onOpenRegular, onUseCalculation }: {
  messages: readonly string[];
  onClose: () => void;
  onOpenRegular: () => void;
  onUseCalculation: (message: string) => Promise<void>;
}) {
  const [values, setValues] = useState<ChatCalculatorValues>(() => chatCalculationValues(messages));
  const [input, setInput] = useState<CalculatorData>();
  const [returning, setReturning] = useState(false);
  const update = (patch: Partial<ChatCalculatorValues>) => setValues((before) => ({ ...before, ...patch }));
  const candidate = calculatorInput(values);
  const byPrice = values.mode === "price-to-margin";
  if (input) return <Dialog title="Тендерный калькулятор" onClose={onClose} closeDisabled={returning} width="1280px"
    description="Временный расчёт из чата. Сохранённые расчёты и открытый черновик остаются без изменений.">
    <div className="dialog-body"><Calculator chatSession={{ input, onReturn: async (result, vat) => {
      setReturning(true);
      try { await onUseCalculation(calculationMessage(result, vat)); }
      finally { setReturning(false); }
    } }} /></div>
  </Dialog>;
  return <Dialog title="Проверьте данные для расчёта" width="610px" onClose={onClose}
    description="Значения берутся из ваших сообщений. Дополнительные расходы можно внести в калькуляторе.">
    <div className="dialog-body">
      {!!messages.length && <details className="chat-calculation-source"><summary>Ваши сообщения</summary><p>{messages.join("\n")}</p></details>}
      <div className="chat-calculation-fields">
        <label className="wide">Цель расчёта<select value={values.mode} onChange={(e) => update({ mode: e.target.value as CalculatorData["mode"] })}>
          <option value="price-to-margin">Прибыль по известной цене</option><option value="margin-to-price">Цена по марже или наценке</option>
        </select></label>
        <label>Себестоимость без НДС, ₽<GroupedNumberInput value={values.cost} min={0} max={MAX_AMOUNT} step={0.01} required placeholder="Укажите сумму" onValueChange={(cost) => update({ cost })} />{amountIssue(values.cost) && <small className="field-error" role="alert">{amountIssue(values.cost)}</small>}</label>
        <label>НДС заказчику<select value={values.vatRate} required onChange={(e) => update({ vatRate: e.target.value === "" ? "" : Number(e.target.value) as CalculatorData["priceVatRate"] })}>
          <option value="">Выберите ставку</option>
          {vatRates.map((rate) => <option value={rate} key={rate}>{rate === 0 ? "Без НДС" : `${rate}%`}</option>)}
        </select></label>
        {byPrice ? <>
          <label>Предлагаемая цена, ₽<GroupedNumberInput value={values.price} min={0.01} max={MAX_AMOUNT} step={0.01} required placeholder="Укажите сумму" onValueChange={(price) => update({ price })} />{amountIssue(values.price) && <small className="field-error" role="alert">{amountIssue(values.price)}</small>}</label>
          <label>Формат цены<select value={values.priceType} onChange={(e) => update({ priceType: e.target.value as CalculatorData["priceAmountType"] })}>
            <option value="with-vat">С НДС</option><option value="without-vat">Без НДС</option>
          </select></label>
        </> : <>
          <label>Целевой показатель<select value={values.targetType} onChange={(e) => update({ targetType: e.target.value as CalculatorData["targetType"] })}>
            <option value="margin">Маржа</option><option value="markup">Наценка</option>
          </select></label>
          <label>Значение, %<GroupedNumberInput value={values.target} required min={0} max={values.targetType === "margin" ? 99 : 10000} onValueChange={(target) => update({ target })} /></label>
        </>}
      </div>
      {!candidate && <p className="help-text" role="status">Укажите ставку НДС и заполните все поля с точностью до двух знаков после запятой. {byPrice ? "Цена должна быть больше нуля." : `Себестоимость должна быть больше нуля. Показатель от 0 до ${values.targetType === "margin" ? 99 : 10000}%.`}</p>}
    </div>
    <footer className="dialog-actions">
      <button type="button" className="secondary" onClick={onOpenRegular}>Открыть обычный калькулятор</button>
      <button type="button" className="primary" disabled={!candidate} onClick={() => setInput(candidate)}>Открыть расчёт</button>
    </footer>
  </Dialog>;
}
