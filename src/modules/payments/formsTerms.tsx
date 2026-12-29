import { contractLabel } from "./contractLabel";
import { useMemo, useState } from "react";
import { GroupedNumberInput } from "../../components/GroupedNumberInput";
import { isDate, ruCalendar } from "./calendar";
import { equalParts, formatMoney, parseMoney, weightedParts } from "./money";
import { validatePlan } from "./engine";
import { buildSchedule, type ScheduleTemplate } from "./schedule";
import { EditorModal, MoneyField, Percentage, dateText, invariant, uid, type EditorProps } from "./formsShared";
import type { DueEvent, Ledger, Line, PaymentPlan, Rule, Stage, Terms } from "./types";

export const ruleLabels: Record<DueEvent, string> = {
  contract: "Заключение договора",
  advance: "Получение аванса",
  acceptance: "Приёмка заказчиком",
  invoice: "Выставление счёта",
  received: "Получение счёта",
};
const newRule = (): Rule => ({ events: ["acceptance"], days: 0, working: false, includeFirst: false, roll: "none" });
const templates: Record<ScheduleTemplate, string> = {
  after: "100% после приёмки",
  half: "50% аванс + 50% после приёмки",
  advance: "Аванс на договор + расчёты по этапам",
  monthly: "Равные ежемесячные платежи",
  custom: "Свой график",
};
const parts = (lines: { amount: number }[]) => lines.reduce((s, l) => s + l.amount, 0);

function DueRuleFields({ value, onChange }: { value: Rule; onChange: (r: Rule) => void }) {
  const set = (p: Partial<Rule>) => onChange({ ...value, ...p });
  return (
    <>
      <div className="pc-sub">Отсчёт от последнего из выбранных событий</div>
      <div className="pc-row">
        {(Object.keys(ruleLabels) as DueEvent[]).map((event) => (
          <label key={event} className="pc-check">
            <input
              type="checkbox"
              checked={value.events.includes(event)}
              onChange={(e) =>
                set({ events: e.target.checked ? [...value.events, event] : value.events.filter((k) => k !== event) })
              }
            />
            {ruleLabels[event]}
          </label>
        ))}
      </div>
      <div className="pc-grid">
        <label>
          Отсрочка, дней
          <GroupedNumberInput
            min={0}
            max={3660}
            required
            value={value.days}
            onValueChange={(n) => set({ days: Number(n) })}
          />
        </label>
        <label>
          Считать дни
          <select value={value.working ? "work" : "all"} onChange={(e) => set({ working: e.target.value === "work" })}>
            <option value="all">Календарные</option>
            <option value="work">Рабочие</option>
          </select>
        </label>
        <label>
          Если срок в выходной
          <select value={value.roll} onChange={(e) => set({ roll: e.target.value as Rule["roll"] })}>
            <option value="none">Не переносить</option>
            <option value="next">Следующий рабочий</option>
            <option value="previous">Предыдущий рабочий</option>
          </select>
        </label>
      </div>
      <label className="pc-check">
        <input type="checkbox" checked={value.includeFirst} onChange={(e) => set({ includeFirst: e.target.checked })} />
        Включить дату события в отсчёт
      </label>
      {!value.events.length && <p className="pc-error">Выберите событие для расчёта срока.</p>}
    </>
  );
}

export function CalendarEditor({ terms, change }: { terms: Terms; change: (p: Partial<Terms>) => void }) {
  const [year, setYear] = useState(Number(terms.date.slice(0, 4)));
  const [note, setNote] = useState("");
  const calendar = terms.calendar || {};
  const data = calendar[year] || ruCalendar[year];
  function saveYear(form: HTMLDivElement) {
    const parse = (name: string) =>
      Array.from(
        new Set(
          (form.querySelector<HTMLInputElement>("input[name=" + name + "]")?.value || "")
            .split(/[\s,;]+/)
            .filter(Boolean),
        ),
      );
    const work = parse("work"),
      off = parse("off");
    if (
      !Number.isInteger(year) ||
      year < 1900 ||
      year > 9999 ||
      [...work, ...off].some((v) => !isDate(year + "-" + v)) ||
      work.some((v) => off.includes(v))
    ) {
      setNote("Проверьте год и даты в формате ММ-ДД. Один день не может быть одновременно рабочим и выходным.");
      return;
    }
    change({ calendar: { ...calendar, [year]: { work, off } } });
    setNote("Календарь на " + year + " год подготовлен. Сохраните условия договора.");
  }
  return (
    <details className="pc-detail">
      <summary>Рабочий календарь · РФ, пятидневка</summary>
      <div className="pc-stack">
        <p className="pc-sub">
          Встроенные годы {Object.keys(ruCalendar).join(", ")}. Для других лет до подтверждения календаря срок по
          рабочим дням требует уточнения. Укажите переносы сверх федеральных праздников и обычных выходных, например
          01-09, 03-09.
        </p>
        <div className="pc-grid">
          <label>
            Год
            <input
              type="number"
              min={1900}
              max={9999}
              value={year || ""}
              onChange={(e) => {
                setYear(Number(e.target.value));
                setNote("");
              }}
            />
          </label>
          <label>
            Дополнительные выходные
            <input name="off" key={"off" + year} defaultValue={data?.off.join(", ")} />
          </label>
          <label>
            Дополнительные рабочие
            <input name="work" key={"work" + year} defaultValue={data?.work.join(", ")} />
          </label>
          <button
            type="button"
            className="secondary small"
            onClick={(e) => saveYear(e.currentTarget.parentElement as HTMLDivElement)}
          >
            Применить год
          </button>
        </div>
        {note && <p role="status">{note}</p>}
      </div>
    </details>
  );
}

function GraphEditor({
  terms,
  protectedLines,
  change,
}: {
  terms: Terms;
  protectedLines: Set<string>;
  change: (p: Partial<Terms>) => void;
}) {
  const [template, setTemplate] = useState<ScheduleTemplate>("custom");
  const [advance, setAdvance] = useState(Math.round(terms.amount * 0.2));
  const [months, setMonths] = useState(12);
  const [first, setFirst] = useState(terms.date);
  const [retention, setRetention] = useState(0);
  const [until, setUntil] = useState("");
  const [rule, setRule] = useState(newRule);
  const [err, setErr] = useState("");
  const [expanded, setExpanded] = useState("");
  const fmt = (n: number) => formatMoney(n, terms.currency);
  const lines = terms.lines;
  function update(id: string, p: Partial<Line>) {
    change({ lines: lines.map((l) => (l.id === id ? { ...l, ...p } : l)) });
  }
  function apply() {
    if (template === "advance" && !(advance > 0)) {
      setErr("Укажите положительную сумму аванса.");
      return;
    }
    if (!rule.events.length && template !== "monthly") {
      setErr("Выберите событие для расчёта срока.");
      return;
    }
    if (retention > 0 && !until) {
      setErr("Укажите дату окончания удержания.");
      return;
    }
    const rows = buildSchedule(terms, template, {
      advance,
      firstDate: first,
      months,
      rule,
      retention,
      retentionDate: until,
    });
    if (!rows.length) {
      setErr("Проверьте сумму этапов, аванс, удержание и число платежей.");
      return;
    }
    change({ lines: rows });
    setTemplate("custom");
    setExpanded("");
    setErr("");
  }
  const left = terms.amount - parts(lines);
  const missing = terms.stages
    .map((s) => ({
      name: s.name,
      amount: s.amount - lines.reduce((v, l) => v + parts(l.parts.filter((p) => p.stageId === s.id)), 0),
    }))
    .filter((s) => s.amount !== 0);
  return (
    <section className="pc-stack">
      <div className="pc-row">
        <strong>График поступлений</strong>
        <span>Назначено {fmt(parts(lines))}</span>
        <span className={left ? "danger" : ""}>Осталось {fmt(left)}</span>
      </div>
      {protectedLines.size > 0 ? (
        <p className="pc-note">
          Строки с поступлениями, документами и переносами сохраняются. Меняйте открытые части вручную.
        </p>
      ) : (
        <>
          <label>
            Шаблон графика
            <select
              value={template}
              onChange={(e) => {
                setTemplate(e.target.value as ScheduleTemplate);
                setErr("");
              }}
            >
              {(Object.keys(templates) as ScheduleTemplate[]).map((t) => (
                <option key={t} value={t}>
                  {templates[t]}
                </option>
              ))}
            </select>
          </label>
          {template !== "custom" && (
            <div className="pc-box pc-stack">
              <div className="pc-grid">
                {template === "advance" && <MoneyField label="Сумма аванса" value={advance} onChange={setAdvance} />}
                {template === "monthly" && (
                  <label>
                    Число месяцев
                    <GroupedNumberInput min={1} max={120} value={months} onValueChange={(s) => setMonths(Number(s))} />
                  </label>
                )}
                {template !== "after" && (
                  <label>
                    {template === "monthly" ? "Первый срок" : "Срок аванса"}
                    <input type="date" value={first} onChange={(e) => setFirst(e.target.value)} />
                  </label>
                )}
                <MoneyField label="Гарантийное удержание" value={retention} onChange={setRetention} optional />
                {retention > 0 && (
                  <label>
                    Срок возврата удержания
                    <input type="date" value={until} onChange={(e) => setUntil(e.target.value)} />
                  </label>
                )}
              </div>
              {template !== "monthly" && <DueRuleFields value={rule} onChange={setRule} />}
              {err && (
                <div role="alert" className="pc-error">
                  {err}
                </div>
              )}
              <button type="button" className="secondary" onClick={apply}>
                {lines.length ? "Заменить строки по шаблону" : "Применить шаблон"}
              </button>
            </div>
          )}
        </>
      )}
      {!!missing.length && (
        <div className="pc-note">
          Распределите в графике по этапам · {missing.map((x) => x.name + " " + fmt(x.amount)).join(" · ")}
        </div>
      )}
      {lines.map((l, i) => {
        const locked = protectedLines.has(l.id);
        return (
          <details
            className="pc-detail"
            key={l.id}
            open={expanded === l.id}
            onToggle={(e) => {
              if (e.currentTarget.open) setExpanded(l.id);
              else setExpanded((previous) => (previous === l.id ? "" : previous));
            }}
          >
            <summary>
              {i + 1}. {l.kind} ·{" "}
              {l.parts.length === 1 &&
                (terms.stages.find((s) => s.id === l.parts[0].stageId)?.name || "Уточнить этап") + " · "}
              {fmt(l.amount)} ·{" "}
              {l.rule
                ? l.rule.events.map((e) => ruleLabels[e]).join(" + ") + " + " + l.rule.days + " дн."
                : l.due
                  ? dateText(l.due)
                  : "Уточнить срок"}
            </summary>
            {expanded === l.id && (
              <div className="pc-stack">
                <div className="pc-grid">
                  <label>
                    Вид
                    <select
                      value={l.kind}
                      disabled={locked}
                      onChange={(e) => update(l.id, { kind: e.target.value as Line["kind"] })}
                    >
                      {["Аванс", "Промежуточный", "Расчёт", "Удержание"].map((v) => (
                        <option key={v}>{v}</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Основание
                    <input value={l.basis || ""} onChange={(e) => update(l.id, { basis: e.target.value })} />
                  </label>
                  <label>
                    Прогноз поступления
                    <input
                      type="date"
                      value={l.forecast || ""}
                      onChange={(e) => update(l.id, { forecast: e.target.value })}
                    />
                  </label>
                </div>
                <label className="pc-check">
                  <input
                    type="checkbox"
                    checked={!!l.invoiceRequired}
                    onChange={(e) => update(l.id, { invoiceRequired: e.target.checked })}
                  />
                  Нужно выставить счёт
                </label>
                <div className="pc-grid">
                  {terms.stages.map((s) => (
                    <MoneyField
                      key={s.id}
                      label={s.name}
                      value={l.parts.find((p) => p.stageId === s.id)?.amount || 0}
                      optional
                      onChange={(amount) => {
                        const list = [
                          ...l.parts.filter((p) => p.stageId !== s.id),
                          ...(amount ? [{ stageId: s.id, amount }] : []),
                        ];
                        update(l.id, { parts: list, amount: parts(list) });
                      }}
                    />
                  ))}
                </div>
                <strong>Всего {fmt(l.amount)}</strong>
                <div className="pc-grid">
                  <label>
                    Срок
                    <select
                      value={l.rule ? "rule" : "fixed"}
                      onChange={(e) =>
                        update(l.id, { rule: e.target.value === "rule" ? newRule() : undefined, due: undefined })
                      }
                      disabled={locked}
                    >
                      <option value="fixed">По дате</option>
                      <option value="rule">По событию</option>
                    </select>
                  </label>
                  {!l.rule && (
                    <label>
                      Договорная дата
                      <input
                        type="date"
                        disabled={locked}
                        value={l.due || ""}
                        onChange={(e) => update(l.id, { due: e.target.value || undefined })}
                      />
                    </label>
                  )}
                </div>
                {l.rule && (
                  <fieldset disabled={locked}>
                    <DueRuleFields value={l.rule} onChange={(rule) => update(l.id, { rule })} />
                  </fieldset>
                )}
                {locked ? (
                  <p className="pc-sub">Для изменения срока используйте «Перенести срок» в графике.</p>
                ) : (
                  <button
                    className="secondary small"
                    type="button"
                    onClick={() => change({ lines: lines.filter((x) => x.id !== l.id) })}
                  >
                    Убрать строку
                  </button>
                )}
              </div>
            )}
          </details>
        );
      })}
      <button
        type="button"
        className="secondary"
        onClick={() => {
          const id = uid();
          setExpanded(id);
          change({ lines: [...lines, { id, amount: 0, kind: "Расчёт", changes: [], parts: [] }] });
        }}
      >
        Добавить строку
      </button>
      <CalendarEditor terms={terms} change={change} />
    </section>
  );
}

export function latestDraft(plan: PaymentPlan) {
  const versions = [...plan.versions].sort((a, b) => a.date.localeCompare(b.date));
  const last = versions[versions.length - 1];
  return last && !last.approved ? last : undefined;
}
// A previously booked payment on «Весь договор» keeps its line and stage IDs.
// Only the newly added stages receive new rows. Approval checks the paid floor.
export function projectedSplit(terms: Terms, protectedLines: Set<string>): Line[] {
  const rows = buildSchedule(terms, "after");
  if (!protectedLines.size) return rows;
  const prior = terms.lines[0];
  const stageId = prior?.parts[0]?.stageId;
  if (!prior || !stageId) return terms.lines;
  return rows.map((row) =>
    row.parts[0]?.stageId === stageId ? { ...prior, amount: row.amount, parts: row.parts } : row,
  );
}
const plusStage = (n: number): Stage => ({ id: uid(), name: "Этап " + n, amount: 0, progress: [] });
type Mode = "equal" | "amount" | "percent" | "manual";
export function TermsDialog({
  result,
  snapshot,
  token,
  commit,
  onClose,
  ledger,
  tab = "stages",
}: EditorProps & { ledger: Ledger; tab?: "stages" | "lines" }) {
  const p = result.record.payload,
    plan = result.plan;
  const draft = latestDraft(plan);
  const previous = result.terms;
  const [terms, setTerms] = useState<Terms>(() =>
    draft
      ? { ...draft, date: draft.date || snapshot.date }
      : {
          ...previous,
          id: uid(),
          date: p.payments ? snapshot.date : previous.date || snapshot.date,
          basis: p.payments ? "" : previous.basis,
        },
  );
  const [active, setActive] = useState(tab);
  const [count, setCount] = useState(Math.max(2, terms.stages.length));
  const [mode, setMode] = useState<Mode>("manual");
  const [manualWeights, setManualWeights] = useState(terms.stages.some((s) => s.weight != null));
  const [ratios, setRatios] = useState<Record<string, number>>({});
  const [difference, setDifference] = useState(0);
  const [confirm, setConfirm] = useState(false);
  const [graphTouched, setGraphTouched] = useState(false);
  const [notice, setNotice] = useState("");
  const change = (patch: Partial<Terms>) => setTerms((v) => ({ ...v, ...patch }));
  const fmt = (n: number) => formatMoney(n, terms.currency);
  const links = useMemo(
    () => [
      ...ledger.operations
        .filter((op) => !op.cancelled)
        .flatMap((op) => op.allocations)
        .filter((a) => a.contractId === result.id),
      ...(plan.legacy?.allocations ?? []),
    ],
    [ledger, result.id, plan.legacy],
  );
  const protectedLines = useMemo(
    () =>
      new Set<string>([
        ...links.flatMap((a) => (a.lineId ? [a.lineId] : [])),
        ...plan.documents.flatMap((d) => d.lineIds || []),
        ...terms.lines.filter((l) => l.changes.length > 0).map((l) => l.id),
      ]),
    [links, plan.documents, terms.lines],
  );
  const linked = (s: Stage) =>
    s.progress.length > 0 ||
    links.some((a) => a.stageId === s.id) ||
    plan.documents.some((d) => d.parts.some((p) => p.stageId === s.id));
  const closed = (s: Stage) =>
    result.stages.some(
      (old) => old.id === s.id && old.amount > 0 && old.paid >= old.amount && old.accepted >= old.amount,
    );
  const share = parseMoney(p.ourShareAmount) || 0;
  const askConfirm = !!share && share !== parseMoney(p.adjustedAmount ?? p.amount);
  const diff = terms.amount - parts(terms.stages);
  const available = terms.amount - parts(terms.stages.filter(closed));
  const weights = terms.stages.reduce((s, x) => s + (x.weight || 0), 0);
  const modified =
    terms.stages.length !== previous.stages.length ||
    terms.stages.some((s) => !previous.stages.some((prev) => s.id === prev.id && s.amount === prev.amount));
  const virtual = "original-" + result.id;
  const canAuto =
    !graphTouched &&
    terms.lines.every((l) => l.id === "balance-" + result.id) &&
    (!protectedLines.size || terms.stages.some((s) => s.id === terms.lines[0]?.parts[0]?.stageId && s.amount > 0));
  const projected = useMemo(
    () => (canAuto && modified && !diff ? projectedSplit(terms, protectedLines) : terms.lines),
    [canAuto, modified, diff, terms, protectedLines],
  );
  function applySplit() {
    if (!Number.isInteger(count) || count < 1 || count > 120) {
      setNotice("Укажите от 1 до 120 этапов.");
      return;
    }
    if (terms.stages.slice(count).some(linked)) {
      setNotice("Нельзя убрать этап с документами, выполнением или оплатами.");
      return;
    }
    const opened = count - terms.stages.filter(closed).length;
    if (opened < 1 || available < 0) {
      setNotice("Оставьте хотя бы один открытый этап и проверьте новую цену.");
      return;
    }
    const ratiosList = equalParts(10000, opened);
    const amounts = mode === "percent" ? weightedParts(available, ratiosList) : equalParts(available, opened);
    const stages = Array.from({ length: count }, (_, i) => terms.stages[i] || plusStage(i + 1));
    let j = 0;
    const nextRatios: Record<string, number> = {};
    change({
      stages: stages.map((s, i) => {
        if (closed(s)) return s;
        nextRatios[s.id] = ratiosList[j] / 100;
        return {
          ...s,
          name: s.name === "Весь договор" && count > 1 ? "Этап " + (i + 1) : s.name,
          amount: mode === "equal" || mode === "percent" ? amounts[j++] : s.amount,
        };
      }),
    });
    setRatios(nextRatios);
    setDifference(mode === "equal" ? amounts[opened - 1] - amounts[0] : 0);
    setNotice("");
  }
  function applyRatio(id: string, ratio: number) {
    const next = { ...ratios, [id]: ratio };
    const open = terms.stages.filter((s) => !closed(s));
    const coefficients = open.map((s) => next[s.id] ?? (available ? (s.amount * 100) / available : 0));
    const full = Math.abs(coefficients.reduce((n, x) => n + x, 0) - 100) < 1e-8;
    const amounts = full
      ? weightedParts(available, coefficients)
      : coefficients.map((r) => Math.round((available * r) / 100));
    setRatios(next);
    setDifference(
      full ? amounts[amounts.length - 1] - Math.round((available * coefficients[coefficients.length - 1]) / 100) : 0,
    );
    let i = 0;
    change({ stages: terms.stages.map((s) => (closed(s) ? s : { ...s, amount: amounts[i++] })) });
  }
  function setStage(id: string, patch: Partial<Stage>) {
    change({ stages: terms.stages.map((s) => (s.id === id ? { ...s, ...patch } : s)) });
  }
  async function save(asDraft: boolean) {
    invariant(terms.stages.length > 0, "Нужен хотя бы один этап.");
    invariant(
      terms.stages.every((s) => s.name.trim() && s.amount >= 0),
      "Проверьте названия и суммы этапов.",
    );
    invariant(
      terms.stages.every(
        (s) =>
          (!s.start || !s.end || s.start <= s.end) && (!s.actualStart || !s.actualEnd || s.actualStart <= s.actualEnd),
      ),
      "Окончание этапа раньше начала.",
    );
    const version = {
      ...terms,
      approved: !asDraft,
      basis: terms.basis.trim() || "Черновик",
      stages: terms.stages.map((s) => ({ ...s, weight: manualWeights ? s.weight : undefined })),
      lines: projected.map((l) => ({ ...l, original: l.original || l.due })),
    };
    if (!asDraft) {
      invariant(terms.amount > 0 && diff === 0, "Сумма этапов должна совпадать с базой договора до копейки.");
      invariant(terms.basis.trim() && terms.basis !== "Черновик", "Укажите основание утверждённых условий.");
      invariant(!askConfirm || confirm, "Подтвердите выбранную базу учёта.");
      invariant(
        mode !== "percent" ||
          !available ||
          Math.abs(
            terms.stages
              .filter((s) => !closed(s))
              .reduce((n, s) => n + (ratios[s.id] ?? (s.amount * 100) / available), 0) - 100,
          ) < 1e-8,
        "Сумма долей открытой части должна равняться 100%.",
      );
      invariant(!manualWeights || Math.abs(weights - 100) < 1e-8, "Сумма весов этапов должна составлять 100%.");
      invariant(!p.payments || terms.date >= previous.date, "Новая версия не может быть раньше действующей.");
      invariant(parts(projected) === terms.amount, "Распределите сумму договора по графику.");
      for (const s of terms.stages) {
        invariant(
          projected.reduce((n, l) => n + parts(l.parts.filter((p) => p.stageId === s.id)), 0) === s.amount,
          "Сумма по графику не совпадает с ценой этапа «" + s.name + "».",
        );
      }
      for (const l of projected) {
        invariant(
          !l.rule || (l.rule.events.length > 0 && Number.isInteger(l.rule.days) && l.rule.days >= 0),
          "Проверьте события и отсрочку.",
        );
        const old = result.lines.find((x) => x.id === l.id);
        invariant(!old || l.amount >= old.paid, "Строка графика уже оплачена на большую сумму.");
        invariant(
          links.every((a) => a.lineId !== l.id || !a.stageId || l.parts.some((part) => part.stageId === a.stageId)),
          "К строке и этапу привязаны суммы. Сначала измените распределение оплаты или сальдо.",
        );
      }
      for (const a of links) {
        invariant(
          (!a.lineId || projected.some((l) => l.id === a.lineId)) &&
            (!a.stageId || terms.stages.some((s) => s.id === a.stageId)),
          "Сначала измените распределение поступлений или сальдо на действующие этапы и строки графика.",
        );
      }
    }
    // Only a real approved schedule can be the original plan. Keep an active projection while a draft is pending.
    const replaceVirtual =
      !asDraft &&
      (!p.payments ||
        (previous.id === virtual &&
          terms.amount === previous.amount &&
          !links.length &&
          !plan.documents.length &&
          !previous.stages.some((s) => s.progress.length) &&
          !previous.lines.some((l) => l.changes.length)));
    const versions = [
      ...plan.versions.filter((v) => v.id !== draft?.id && (!replaceVirtual || v.id !== virtual)),
      version,
    ];
    const next = { ...plan, versions };
    const issues = validatePlan(next);
    invariant(!issues.length, issues.join(" "));
    await commit({
      plans: { [result.id]: next },
      action:
        (asDraft ? "Черновик условий" : "Утверждены условия") + " · " + version.basis + " · " + fmt(version.amount),
    });
  }
  return (
    <EditorModal
      token={token}
      title="Этапы и график поступлений"
      description={contractLabel(p.number) + " · " + p.customer + " · " + fmt(previous.amount)}
      width="980px"
      onSave={save}
      onClose={onClose}
      withDraft
      saveText="Утвердить"
      summary={
        <div>
          <strong>Распределено {fmt(parts(terms.stages))}</strong>
          <br />
          <span className={diff ? "danger" : ""}>Осталось распределить {fmt(diff)}</span>
        </div>
      }
    >
      <div className="pc-grid">
        <MoneyField
          label={terms.currency ? "База учёта, " + terms.currency : "База учёта"}
          value={terms.amount}
          onChange={(amount) => {
            change({ amount });
            setConfirm(false);
          }}
        />
        {!previous.currency && (
          <label>
            Валюта
            <input
              required
              pattern="[A-Z]{3}"
              placeholder="RUB"
              maxLength={3}
              value={terms.currency}
              onChange={(e) => change({ currency: e.target.value.toUpperCase() })}
            />
          </label>
        )}
        <label>
          Действует с
          <input
            type="date"
            required
            value={terms.date}
            min={p.payments ? previous.date : undefined}
            onChange={(e) => change({ date: e.target.value })}
          />
        </label>
        <label>
          НДС по документу
          <input
            value={terms.vat || ""}
            onChange={(e) => change({ vat: e.target.value })}
            placeholder="По условиям договора"
          />
        </label>
        <label className="pc-wide">
          Основание изменения или подтверждения
          <input
            value={terms.basis}
            onChange={(e) => change({ basis: e.target.value })}
            placeholder="Договор, ТЗ или номер допсоглашения"
          />
        </label>
      </div>
      {terms.amount !== previous.amount && (
        <p className="pc-note">
          Изменение цены {fmt(terms.amount - previous.amount)}. Распределите разницу по открытым этапам.
        </p>
      )}
      {askConfirm && (
        <label className="pc-check pc-note">
          <input type="checkbox" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} />
          Полная цена {fmt(parseMoney(p.adjustedAmount ?? p.amount) || 0)}, наша часть {fmt(share)}. Подтверждаю базу{" "}
          {fmt(terms.amount)}.
        </label>
      )}
      <div className="pc-tabs">
        <button type="button" aria-pressed={active === "stages"} onClick={() => setActive("stages")}>
          Этапы · {terms.stages.length}
        </button>
        <button
          type="button"
          aria-pressed={active === "lines"}
          onClick={() => {
            if (canAuto && modified && !diff) {
              change({ lines: projected });
              setGraphTouched(true);
            }
            setActive("lines");
          }}
        >
          График · {projected.length}
        </button>
      </div>
      {active === "stages" ? (
        <>
          <div className="pc-row">
            <label>
              Разбивка
              <select value={mode} onChange={(e) => setMode(e.target.value as Mode)}>
                <option value="manual">Вручную</option>
                <option value="equal">Поровну</option>
                <option value="amount">По суммам</option>
                <option value="percent">В процентах</option>
              </select>
            </label>
            {mode !== "manual" ? (
              <>
                <label>
                  Число этапов
                  <GroupedNumberInput value={count} min={1} max={120} onValueChange={(s) => setCount(Number(s))} />
                </label>
                <button className="secondary" type="button" onClick={applySplit}>
                  Применить разбивку
                </button>
              </>
            ) : (
              <button
                className="secondary"
                type="button"
                onClick={() => change({ stages: [...terms.stages, plusStage(terms.stages.length + 1)] })}
              >
                Добавить этап
              </button>
            )}
            <label className="pc-check">
              <input type="checkbox" checked={manualWeights} onChange={(e) => setManualWeights(e.target.checked)} />
              Вес по трудоёмкости {manualWeights ? "· " + weights.toLocaleString("ru-RU") + "%" : ""}
            </label>
          </div>
          {notice && (
            <p className="pc-error" role="alert">
              {notice}
            </p>
          )}
          {difference !== 0 && (
            <p className="pc-note">
              Разница округления на последнем открытом этапе {fmt(difference)}. Суммы можно изменить до утверждения.
            </p>
          )}
          {diff !== 0 && (
            <button
              type="button"
              className="secondary small"
              onClick={() => {
                const s = [...terms.stages].reverse().find((s) => !closed(s));
                if (!s || s.amount + diff < 0) {
                  setNotice("Проверьте суммы открытых этапов.");
                  return;
                }
                setStage(s.id, { amount: s.amount + diff });
                setMode("manual");
                setDifference(0);
                setRatios({});
              }}
            >
              Отнести остаток {fmt(diff)} на последний открытый этап
            </button>
          )}
          {terms.stages.map((s, i) => (
            <section className="pc-box" key={s.id}>
              <div className="pc-stage-input">
                <label>
                  Этап {i + 1}
                  <input required value={s.name} onChange={(e) => setStage(s.id, { name: e.target.value })} />
                </label>
                <MoneyField
                  label="Цена"
                  value={s.amount}
                  disabled={closed(s)}
                  onChange={(amount) => {
                    setStage(s.id, { amount });
                    setMode("manual");
                    setDifference(0);
                    setRatios({});
                  }}
                />
                {mode === "percent" && !closed(s) && (
                  <Percentage
                    label="Доля открытой части, %"
                    value={ratios[s.id] ?? (available ? (s.amount * 100) / available : 0)}
                    onChange={(ratio) => applyRatio(s.id, ratio)}
                  />
                )}
                {manualWeights && (
                  <Percentage label="Вес, %" value={s.weight ?? 0} onChange={(weight) => setStage(s.id, { weight })} />
                )}
                <label>
                  Срок работ
                  <input type="date" value={s.end || ""} onChange={(e) => setStage(s.id, { end: e.target.value })} />
                </label>
                <button
                  type="button"
                  disabled={linked(s) || closed(s) || terms.stages.length === 1}
                  className="icon-button danger"
                  aria-label={"Убрать " + s.name}
                  onClick={() => change({ stages: terms.stages.filter((x) => x.id !== s.id) })}
                >
                  ×
                </button>
              </div>
              <details className="pc-inline">
                <summary>ТЗ, состав работ, даты и ответственный</summary>
                <div className="pc-grid">
                  <label>
                    Номер ТЗ
                    <input
                      value={s.assignment || ""}
                      onChange={(e) => setStage(s.id, { assignment: e.target.value })}
                    />
                  </label>
                  <label>
                    Ответственный
                    <input
                      value={s.manager || ""}
                      placeholder={p.responsible}
                      onChange={(e) => setStage(s.id, { manager: e.target.value })}
                    />
                  </label>
                  <label>
                    Начало по плану
                    <input
                      type="date"
                      value={s.start || ""}
                      onChange={(e) => setStage(s.id, { start: e.target.value })}
                    />
                  </label>
                  <label>
                    Начало по факту
                    <input
                      type="date"
                      value={s.actualStart || ""}
                      max={snapshot.date}
                      onChange={(e) => setStage(s.id, { actualStart: e.target.value })}
                    />
                  </label>
                  <label>
                    Окончание по факту
                    <input
                      type="date"
                      value={s.actualEnd || ""}
                      max={snapshot.date}
                      onChange={(e) => setStage(s.id, { actualEnd: e.target.value })}
                    />
                  </label>
                  <label className="pc-wide">
                    Состав работ
                    <textarea value={s.scope || ""} onChange={(e) => setStage(s.id, { scope: e.target.value })} />
                  </label>
                </div>
              </details>
            </section>
          ))}
          <div className="pc-sub">
            {result.paidKnown
              ? "С начала договора " + fmt(result.paid) + ", без этапа " + fmt(result.unallocated) + ". "
              : result.plan.legacy?.paidAmount
                ? "По карточке " + fmt(result.plan.legacy.paidAmount) + ". Уточните дату входящего сальдо. "
                : ""}
            Этапы с привязанными документами, платежами и долями сальдо остаются в договоре.
          </div>
          {canAuto && modified && !diff && (
            <div className="pc-note">
              {protectedLines.size
                ? "Связанная строка остаётся у исходного этапа. Для новых этапов подготовлены расчёты после приёмки."
                : "В графике подготовлены расчёты после приёмки по каждому этапу."}{" "}
              Проверьте сроки на вкладке «График».
            </div>
          )}
        </>
      ) : (
        <GraphEditor
          terms={terms}
          protectedLines={protectedLines}
          change={(patch) => {
            change(patch);
            setGraphTouched(true);
          }}
        />
      )}
    </EditorModal>
  );
}
