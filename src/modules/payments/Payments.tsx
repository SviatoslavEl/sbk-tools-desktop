import { CurrencyReview, currencyPanel } from "./CurrencyReview";
import { saveChartPdf, type ChartPdfPanel } from "../../lib/chartPdf";
import { paymentReport } from "./paymentReport";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useViewState } from "../../hooks/useViewState";
import { daysBetween, isDate } from "./calendar";
import { CalendarView } from "./CalendarView";
import { ContractPayments } from "./ContractPayments";
import { exportPayments, type PaymentExportMode } from "./excel";
import { Journal, Register, type PayInput } from "./Journal";
import { Migration } from "./Migration";
import { Overview } from "./Overview";
import { PaymentCharts } from "./PaymentCharts";
import { PaymentDialog } from "./PaymentDialog";
import { PaymentImport } from "./PaymentImport";
import { restrictedSnapshot } from "./privacy";
import { client, company, dateText, initialFilter, managers, matches, quickLabels, subset } from "./selection";
import { atDay, EMPTY_LEDGER, usePaymentData, usePaymentSource, useToday } from "./store";
import { quickPeriod } from "./insights";
import "./payments.css";
import "./overview.css";

interface Props {
  root: string;
  openId?: string;
  onOpened: () => void;
  onContract: (id: string) => void;
}
const tabs = ["Сводка", "Графики", "Договоры и этапы", "Календарь", "Платежи"] as const;
const formats = {
  manager: "Для руководителя",
  full: "Полный реестр",
  contract: "Текущий договор",
  selected: "Только отмеченные",
} as const;
function monthEnd(date: string) {
  return new Date(Date.UTC(+date.slice(0, 4), +date.slice(5, 7), 0)).toISOString().slice(0, 10);
}
const defaults = (today: string) => ({ ...atDay(today), to: monthEnd(today), follow: true });

export function Payments({ root, openId, onOpened, onContract }: Props) {
  const source = usePaymentSource();
  const today = useToday(source.ledger.timeZone);
  const [period, dates] = useViewState("payments.range", () => defaults(today));
  const [filter, apply] = useViewState("payments.filters", initialFilter);
  const [tab, setTab] = useViewState<(typeof tabs)[number]>("payments.view", tabs[0]);
  const [expandFilters, toggleFilters] = useState(false);
  const [summaryExpanded, showFilters] = useState(false);
  const summary = tab === "Сводка";
  const charts = tab === "Графики";
  const [selection, select] = useViewState<string[]>("payments.checked", []);
  const [contract, inspect] = useState<{ id: string; stageId?: string }>();
  const [entry, request] = useState<PayInput>();
  const [file, importing] = useState(false),
    [migration, migrate] = useState(false);
  const [mode, format] = useViewState<PaymentExportMode>("payments.export", "manager");
  const [currentPlan, setCurrentPlan] = useViewState("payments.actual", false);
  const [monthly, setMonthly] = useViewState("payments.monthly", false);
  const [meeting, present] = useState(false),
    [hidden, conceal] = useState(false);
  const [writing, write] = useState(false),
    [notice, report] = useState(""),
    [error, fail] = useState("");
  const area = useRef<HTMLDivElement>(null),
    offset = useRef(0);
  const date = period.follow ? today : period.date;
  const invalid =
    ![date, period.from, period.to].every((d) => isDate(d) && d >= "1900-01-01" && d <= "9998-12-31") ||
    period.from > period.to;
  const query = useMemo(
    () => (invalid ? atDay(today) : { date, from: period.from, to: period.to }),
    [today, invalid, date, period.from, period.to],
  );
  const { store, snapshot, ledger, commit, editable, busy } = usePaymentData(root, query, source);
  const live = useMemo(() => snapshot.contracts.filter((c) => !c.record.archived), [snapshot]);
  const currencies = [...new Set(live.map((c) => c.currency))].sort();
  const currency =
    currencies.includes(filter.currency) && filter.currency
      ? filter.currency
      : currencies.includes("RUB")
        ? "RUB"
        : (currencies[0] ?? "RUB");
  const validCurrency = filter.currency === "?" && currencies.includes("") ? "" : currency;
  const missingCurrency = live.filter((c) => !c.currency && !c.excluded).length;
  const all = !filter.customer && !filter.performer && !filter.manager && !filter.quick.length;
  const raw = useMemo(
    () =>
      subset(
        snapshot,
        live.filter(
          (c) => c.currency === validCurrency && matches(c, { ...filter, currency: validCurrency }, query.date),
        ),
      ),
    [snapshot, live, filter, validCurrency, query.date],
  );
  const visible = useMemo(() => (hidden ? restrictedSnapshot(raw) : raw), [raw, hidden]);
  const item = (hidden ? visible.contracts : live).find((c) => c.id === contract?.id);
  const reportMode = contract ? "contract" : mode;
  const exportRows =
    reportMode === "contract"
      ? item
        ? [item]
        : []
      : visible.contracts.filter((c) => !c.excluded && (reportMode !== "selected" || selection.includes(c.id)));
  const count = exportRows.filter((c) => !c.excluded).length;
  const allow = editable && !hidden && !meeting && !invalid;
  const longRange = daysBetween(query.from, query.to) > 730;
  const month = monthly || longRange;
  const { performers, clients, staff } = useMemo(() => {
    const performers = new Map<string, string>(),
      clients = new Map<string, string>(),
      staff = new Set<string>();
    for (const c of live) {
      if (company(c)) performers.set(company(c), c.record.payload.performingLegalEntity);
      if (client(c)) clients.set(client(c), c.record.payload.customer);
      managers(c).forEach((n) => staff.add(n));
    }
    return { performers, clients, staff };
  }, [live]);
  const sort = (map: Map<string, string>) => [...map.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  function clear() {
    dates(defaults(today));
    apply(initialFilter);
    select([]);
    fail("");
    report("");
    inspect(undefined);
  }
  function open(id: string, stageId?: string) {
    offset.current = area.current?.closest(".tool-content")?.scrollTop || 0;
    inspect({ id, stageId });
    migrate(false);
    fail("");
    report("");
  }
  function close() {
    inspect(undefined);
    fail("");
    report("");
  }
  function pay(contractId: string, stageId?: string, lineId?: string) {
    request({ contractId, stageId, lineId, mode: "new" });
  }
  function displayMeeting(show: boolean) {
    present(show);
    conceal(false);
    fail("");
    report("");
    if (!show) inspect(undefined);
  }
  useEffect(() => {
    if (!period.follow || period.date === today) return;
    dates((prev) =>
      prev.from === prev.date.slice(0, 8) + "01" && prev.to === monthEnd(prev.date)
        ? defaults(today)
        : { ...prev, date: today },
    );
  }, [period.follow, period.date, today]);
  useEffect(() => {
    if (!openId || !store.data) return;
    const target = live.find((c) => c.id === openId);
    if (target) {
      if (invalid || (target.excluded && !target.groupTotal && target.record.payload.date > date))
        dates(defaults(today));
      open(openId);
    } else fail("Договор в архиве или недоступен. Проверьте карточку в реестре опыта.");
    onOpened();
  }, [openId, store.data]);
  useEffect(() => {
    const parent = area.current?.closest(".tool-content");
    if (parent) parent.scrollTop = contract ? 0 : offset.current;
    if (meeting) area.current?.scrollTo(0, 0);
  }, [contract?.id, meeting]);
  useEffect(() => {
    if (!meeting) return;
    const el = document.getElementById("root"),
      before = el?.inert;
    if (el) el.inert = true;
    area.current?.focus();
    function key(e: KeyboardEvent) {
      if (e.key === "Escape" && !document.querySelector('[aria-modal="true"]')) displayMeeting(false);
    }
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("keydown", key);
      if (el) el.inert = before ?? false;
    };
  }, [meeting]);
  async function save() {
    if (!count || writing || invalid || busy) return;
    const ids = new Set(exportRows.map((c) => c.id));
    const source = subset(
      snapshot,
      snapshot.contracts.filter((c) => ids.has(c.id)),
    );
    const filters = [performers.get(filter.performer), clients.get(filter.customer), filter.manager, ...filter.quick]
      .filter(Boolean)
      .join(" · ");
    write(true);
    fail("");
    report("");
    try {
      const path = await exportPayments({
        snapshot: source,
        mode: reportMode,
        hidden,
        filters: hidden || contract ? "" : filters,
        currentPlan,
        monthly: month,
        revision: ledger.revision,
        allContracts: all && !hidden && reportMode === "full" && !contract,
      });
      report(path ? "Отчёт сохранён" + (meeting ? "" : " · " + path) : "");
    } catch (e) {
      fail(hidden ? "Не удалось записать отчёт. Проверьте выборку и доступ к файлу." : String(e));
    } finally {
      write(false);
    }
  }
  const pdf = useRef<(() => ChartPdfPanel[]) | null>(null);
  const [writingPdf, setWritingPdf] = useState(false);
  async function savePdf() {
    const t = visible.totals[0];
    if (!t?.count || (t.currency && !pdf.current) || invalid || writing || writingPdf || busy || store.error || store.stale) return;
    const filters = hidden
      ? []
      : [
          filter.performer && "Юрлицо · " + (performers.get(filter.performer) || "недоступно"),
          filter.customer && "Заказчик · " + (clients.get(filter.customer) || "недоступно"),
          filter.manager && "Ответственный · " + filter.manager,
          ...filter.quick,
        ].filter(Boolean);
    fail("");
    report("");
    setWritingPdf(true);
    try {
      const panels = t.currency ? pdf.current!() : [currencyPanel(visible.contracts, meeting || hidden)];
      const current = paymentReport(visible, panels, hidden, filters, charts);
      const path = await saveChartPdf(
        current,
        "Контроль_оплат_" + (charts ? "графики_" : "сводка_") + visible.date + ".pdf",
        {
          revision: ledger.revision,
          versions: visible.contracts
            .filter((c) => !c.excluded)
            .map(({ record: { id, updatedAt } }) => ({ id, updatedAt })),
        },
      );
      if (path) report(meeting ? "PDF сохранён" : "PDF сохранён · " + path);
    } catch (e) {
      fail(hidden ? "Не удалось записать PDF. Проверьте выборку и доступ к файлу." : String(e));
    } finally {
      setWritingPdf(false);
    }
  }
  const excel = (
    <div className="pay-export">
      {!contract && (charts || summary || meeting) && (
        <button
          type="button"
          className="secondary pay-chart-pdf"
          title="Сохранить в PDF графики и точные суммы по всей выборке"
          disabled={
            !visible.totals[0]?.count || invalid || writing || writingPdf || busy || !!store.error || store.stale
          }
          onClick={savePdf}
        >
          <svg
            width="15"
            height="15"
            aria-hidden="true"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4" />
          </svg>
          {writingPdf ? "Готовлю PDF…" : "В PDF"}
        </button>
      )}
      <small title="Договоры для Excel">
        {count} дог.{((!charts && !summary) || contract) && " · " + dateText(period.from) + " — " + dateText(period.to)}
      </small>
      <button
        className="primary"
        onClick={save}
        disabled={!count || invalid || writing || writingPdf || busy || !!store.error || store.stale}
        title={count ? "Сохранить XLSX" : "Отметьте договоры или откройте нужную карточку"}
      >
        {writing ? "Выгружаю…" : "В Excel"}
      </button>
      <select
        aria-label="Форма Excel"
        value={reportMode}
        disabled={writing || !!contract}
        onChange={(e) => format(e.target.value as PaymentExportMode)}
      >
        {Object.entries(formats).map(([v, label]) => (
          <option key={v} value={v}>
            {label}
          </option>
        ))}
      </select>
    </div>
  );
  const actions = { snapshot: visible, open, pay: allow ? pay : undefined };
  const overviewProps = { ...actions, pdf, meeting, currentPlan, monthly: month, setMonthly, setCurrentPlan };
  const filterLabels = [
    filter.performer && (performers.get(filter.performer) || "Юрлицо недоступно"),
    filter.customer && (clients.get(filter.customer) || "Заказчик недоступен"),
    filter.manager,
    ...filter.quick,
  ].filter(Boolean);
  const body = (
    <div
      ref={area}
      className={"pay-area pay-root" + (meeting ? " pay-meeting" : "")}
      tabIndex={-1}
      data-workspace-viewer-allowed
    >
      {meeting ? (
        <div className="pay-heading">
          <div>
            <h2>Контроль оплат · {validCurrency || "Валюта не указана"}</h2>
            <small>
              На {dateText(date)} · {dateText(query.from)} — {dateText(query.to)}
            </small>
          </div>
          <label>
            <input
              type="checkbox"
              checked={hidden}
              onChange={() => {
                conceal(!hidden);
                inspect(undefined);
                report("");
                fail("");
              }}
            />{" "}
            Скрыть конфиденциальные данные
          </label>
          {excel}
          <button className="secondary" onClick={() => displayMeeting(false)}>
            Выйти из показа
          </button>
        </div>
      ) : (
        <div className="pay-heading">
          {!contract ? (
            <div role="group" aria-label="Разделы контроля оплат" className="pay-tabs">
              {tabs.map((t) => (
                <button
                  key={t}
                  aria-pressed={tab === t}
                  onClick={() => {
                    setTab(t);
                    report("");
                    fail("");
                  }}
                >
                  {t}
                </button>
              ))}
            </div>
          ) : (
            <div className="pay-detail-title">
              <b>Этапы и оплаты</b>
              <small role="status" title={store.cacheNotice}>
                {store.stale ? (store.refreshing ? "Обновление…" : "Данные устарели") : store.cacheNotice}
              </small>
            </div>
          )}
          {charts && !contract && (
            <button className="secondary" aria-expanded={expandFilters} onClick={() => toggleFilters(!expandFilters)}>
              {expandFilters ? "Свернуть фильтры" : "Период и фильтры"}
              {filterLabels.length ? " · " + filterLabels.length : ""} {expandFilters ? "▴" : "▾"}
            </button>
          )}
          {!contract && (
            <button className="secondary" disabled={invalid} onClick={() => displayMeeting(true)}>
              Показать руководителю
            </button>
          )}
          {excel}
        </div>
      )}
      {!contract && mode === "contract" && !meeting && (
        <small>Откройте договор для выгрузки его графика или выберите общую форму Excel.</small>
      )}
      {summary && !meeting && !contract && (
        <div className="pay-toolbar">
          <div role="group" aria-label="Быстрый выбор периода" className="pay-preset">
            {(
              [
                [1, "Месяц"],
                [3, "Квартал"],
                [12, "Год"],
              ] as const
            ).map(([m, label]) => {
              const range = quickPeriod(query.date, m);
              return (
                <button
                  key={m}
                  aria-pressed={!invalid && range.from === period.from && range.to === period.to}
                  disabled={invalid}
                  onClick={() => {
                    dates({ ...period, ...range });
                    setMonthly(m === 12);
                  }}
                >
                  {label}
                </button>
              );
            })}
          </div>
          {!invalid && (
            <small>
              {dateText(period.from)} — {dateText(period.to)}
              {date === today && " · на " + dateText(date)} · {validCurrency || "Валюта не указана"}
            </small>
          )}
          {missingCurrency > 0 && currencies.length > 1 && (
            <button className="secondary" onClick={() =>
              apply({ ...filter, currency: validCurrency ? "?" : currencies.includes("RUB") ? "RUB" : currencies.find(Boolean)! })
            }>
              {validCurrency ? "Без валюты · " + missingCurrency : "К договорам в " + (currencies.includes("RUB") ? "RUB" : currencies.find(Boolean))}
            </button>
          )}
          <button className="secondary" aria-expanded={summaryExpanded} onClick={() => showFilters(!summaryExpanded)}>
            {summaryExpanded ? "Свернуть фильтры" : "Период и фильтры"}
            {filterLabels.length ? " · " + filterLabels.length : ""} {summaryExpanded ? "▴" : "▾"}
          </button>
          {allow && (
            <button className="primary" onClick={() => request({ mode: "new" })}>
              + Внести оплату
            </button>
          )}
        </div>
      )}
      {((charts && !expandFilters) || (summary && !summaryExpanded)) &&
        !invalid &&
        !meeting &&
        !contract &&
        filterLabels.length > 0 && (
          <div className="payviz-filter-toggle">
            <small>{filterLabels.join(" · ")}</small>
            <button className="pay-text" onClick={clear}>
              Сбросить
            </button>
          </div>
        )}
      {!contract && !meeting && (invalid || (summary ? summaryExpanded : !charts || expandFilters)) && (
        <>
          <div className="pay-filters">
            <label
              title={"Часовой пояс расчёта · " + (ledger.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone)}
            >
              На дату
              <input
                type="date"
                value={date}
                onChange={(e) => dates({ ...period, date: e.target.value, follow: e.target.value === today })}
              />
            </label>
            <label>
              Период с
              <input type="date" value={period.from} onChange={(e) => dates({ ...period, from: e.target.value })} />
            </label>
            <label>
              По
              <input type="date" value={period.to} onChange={(e) => dates({ ...period, to: e.target.value })} />
            </label>
            <label>
              Наше юрлицо
              <select value={filter.performer} onChange={(e) => apply({ ...filter, performer: e.target.value })}>
                <option value="">Все юрлица</option>
                {sort(performers).map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Заказчик
              <select value={filter.customer} onChange={(e) => apply({ ...filter, customer: e.target.value })}>
                <option value="">Все заказчики</option>
                {sort(clients).map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Ответственный
              <select value={filter.manager} onChange={(e) => apply({ ...filter, manager: e.target.value })}>
                <option value="">Все сотрудники</option>
                {[...staff].sort().map((m) => (
                  <option key={m}>{m}</option>
                ))}
              </select>
            </label>
            <label>
              Валюта
              <select value={validCurrency || "?"} onChange={(e) => apply({ ...filter, currency: e.target.value })}>
                {(currencies.length ? currencies : ["RUB"]).map((v) => (
                  <option key={v} value={v || "?"}>
                    {v || "Не указана"}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="pay-options pay-quick">
            {quickLabels.map((q) => (
              <button
                key={q}
                aria-label={q}
                aria-pressed={filter.quick.includes(q)}
                onClick={() =>
                  apply({
                    ...filter,
                    quick: filter.quick.includes(q) ? filter.quick.filter((v) => v !== q) : [...filter.quick, q],
                  })
                }
              >
                {q}
              </button>
            ))}
            <button className="pay-text" onClick={clear}>
              Сбросить
            </button>
            {allow && !summary && tab !== "Платежи" && (
              <button className="primary" onClick={() => request({ mode: "new" })}>
                + Внести оплату
              </button>
            )}
          </div>
        </>
      )}
      {store.loading && <p role="status">Загружаем договоры и журнал поступлений…</p>}
      {!contract && !meeting && store.stale && store.cacheNotice && <p role="status">{store.cacheNotice}</p>}
      {!meeting && store.error && (
        <p role="alert">
          {store.error}{" "}
          <button className="secondary" onClick={() => void store.reload()}>
            Повторить
          </button>
        </p>
      )}
      {busy && <p role="status">Сохраняем изменения…</p>}
      {writing && <progress aria-label="Создание книги Excel" />}
      {writingPdf && <progress aria-label="Создание PDF" />}
      {error && (
        <p className="pay-late" role="alert">
          {error}
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
      {hidden && <small>Ограниченный показ · только разрешённые суммы, без имён и реквизитов.</small>}
      {!meeting && !invalid && date !== today && (
        <div>
          Срез на {dateText(date)} · только просмотр{" "}
          <button className="pay-text" onClick={() => dates({ ...period, date: today, follow: true })}>
            На сегодня
          </button>
        </div>
      )}
      {invalid ? (
        <p role="alert">Укажите корректные даты. Начало периода должно быть не позже конца.</p>
      ) : (
        !store.loading && (
          <>
            {item ? (
              <ContractPayments
                key={item.id}
                result={item}
                snapshot={hidden ? visible : snapshot}
                ledger={meeting ? EMPTY_LEDGER : ledger}
                commit={commit}
                onClose={close}
                editable={allow}
                refreshing={store.stale && !invalid && date === today}
                hidden={hidden}
                meeting={meeting}
                stageId={contract?.stageId}
                onPay={(stageId, lineId) => pay(item.id, stageId, lineId)}
                onContract={() => onContract(item.id)}
              />
            ) : contract ? (
              <button className="secondary" onClick={close}>
                Договор недоступен · вернуться
              </button>
            ) : (summary || charts || meeting) && visible.totals[0]?.currency === "" ? (
              <CurrencyReview contracts={visible.contracts} open={open} meeting={meeting || hidden} />
            ) : charts ? (
              <PaymentCharts key={String(hidden)} {...overviewProps} hidden={hidden} />
            ) : meeting || tab === "Сводка" ? (
              <Overview {...overviewProps} />
            ) : tab === "Договоры и этапы" ? (
              <Register {...actions} selected={selection} select={select} />
            ) : tab === "Календарь" ? (
              <CalendarView key={date} today={today} {...actions} />
            ) : (
              <Journal
                {...actions}
                ledger={ledger}
                all={all}
                currency={validCurrency}
                edit={allow ? request : undefined}
                importFile={() => importing(true)}
                migration={() => migrate(true)}
              />
            )}
          </>
        )
      )}
      {entry && (
        <PaymentDialog
          {...entry}
          snapshot={snapshot}
          ledger={ledger}
          commit={commit}
          onClose={() => request(undefined)}
        />
      )}
      {file && (
        <PaymentImport
          snapshot={snapshot}
          ledger={ledger}
          commit={commit}
          readOnly={!editable && !busy}
          onClose={() => importing(false)}
          inns={Object.fromEntries((store.data?.directory?.companies ?? []).map((c) => [c.id, c.inn]))}
        />
      )}
      {migration && (
        <Migration snapshot={snapshot} commit={commit} onClose={() => migrate(false)} editable={editable} open={open} />
      )}
    </div>
  );
  return meeting ? createPortal(body, document.body) : body;
}
export default Payments;
