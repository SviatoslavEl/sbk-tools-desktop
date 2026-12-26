import { paymentFieldLocked } from "./paymentGuard";
import { GroupedNumberInput } from "../../components/GroupedNumberInput";
import type { ContractData, ContractDocument } from "./types";
import {
  matchesPeriod,
  dateNames,
  isAct,
  superseded,
  contractEvidence,
  checkedDocument,
  experienceAmount,
  type ExperienceRules,
} from "./evidence";

import { contractAmountText, currencyLabel } from "./contractAmount";
import { effectiveAmount } from "./validation";

export function AmountSummary({ item: c, layout = "column" }: { item: ContractData; layout?: "column" | "field" }) {
  const amount = effectiveAmount(c) ?? c.adjustedAmount ?? c.amount;
  const rub = experienceAmount(c);
  const equivalent = c.currency !== "RUB" && (
    <small>{rub === null ? "Эквивалент не подтверждён" : contractAmountText(rub / 100) + " ₽"}</small>
  );
  if (layout === "field") {
    return (
      <div className="contract-price">
        <span>Действующая цена</span>
        <div className="contract-price-value">
          <span className="registry-money">{contractAmountText(amount)}</span>
          <span className="contract-price-currency">{currencyLabel(c.currency)}</span>
        </div>
        {equivalent}
      </div>
    );
  }
  return (
    <>
      <span className="registry-money">{contractAmountText(amount, "column", c.currency)}</span>
      {equivalent}
    </>
  );
}

export function EvidenceBadge({ item, rules }: { item: ContractData; rules?: ExperienceRules }) {
  const c = item,
    x = contractEvidence(item, rules);
  return (
    <details className="experience-status" onDoubleClick={(e) => e.stopPropagation()}>
      <summary className={x.ready ? "success" : "warning"}>{x.status}</summary>
      {x.reasons.map((reason) => (
        <small key={reason}>{reason}</small>
      ))}
      <small>
        Принято по актам ·{" "}
        {x.acceptedAmount === null
          ? "нет подтверждения"
          : contractAmountText(x.acceptedAmount, "column", c.currency)}
      </small>
      <small>
        Осталось подтвердить ·{" "}
        {x.missingAmount === null
          ? "сумма неизвестна"
          : contractAmountText(x.missingAmount, "column", c.currency)}
      </small>
      <small>Оплата · {x.paid ? "подтверждена" : "требует проверки"}</small>
    </details>
  );
}
export function EvidenceFields({
  item: c,
  original,
  update,
}: {
  item: ContractData;
  original?: ContractData;
  update: <K extends keyof ContractData>(k: K, v: ContractData[K]) => void;
}) {
  return (
    <details className="experience-panel">
      <summary>Рамочный договор, задания и подтверждения</summary>
      <p>
        Укажите один номер рамки для связанных работ, отдельный номер задания и этапа для каждой части. Лимит
        рамки в расчёт не входит.
      </p>
      <div className="form-grid">
        {(
          [
            ["frameId", "Код рамочного договора"],
            ["assignmentId", "Задание / ТЗ"],
            ["projectId", "Проект"],
            ["milestoneId", "Этап"],
            ["useInBids", "Использование в заявках"],
          ] as const
        ).map(([field, label]) => (
          <label key={field}>
            {label}
            <input value={c[field] ?? ""} onChange={(e) => update(field, e.target.value)} />
          </label>
        ))}
        {(
          [
            ["frameLimit", "Лимит рамки"],
            ["adjustedAmount", "Цена с учётом ДС"],
            ["eligibleAmount", "Стоимость подходящих работ"],
          ] as const
        ).map(([key, label]) => (
          <label key={key}>
            {label}
            <GroupedNumberInput
              min={0}
              step=".01"
              value={c[key] ?? ""}
              disabled={paymentFieldLocked(original,key)}
              onValueChange={(v) => update(key, v === "" ? undefined : Number(v))}
            />
          </label>
        ))}
        <AmountSummary item={c} layout="field" />
        <label>
          База цены
          <select
            value={c.taxBase ?? ""}
            disabled={paymentFieldLocked(original,"taxBase")}
            onChange={(e) => update("taxBase", (e.target.value as ContractData["taxBase"]) || undefined)}
          >
            <option value="">Не уточнена</option>
            <option value="gross">С НДС</option>
            <option value="net">Без НДС</option>
            <option value="exempt">НДС не начисляется</option>
          </select>
        </label>
        {c.currency && c.currency !== "RUB" && (
          <>
            <label>
              Котировка
              <select
                value={c.fxDirection ?? "rubPerUnit"}
                onChange={(e) => update("fxDirection", e.target.value as ContractData["fxDirection"])}
              >
                <option value="rubPerUnit">Рублей за {c.currency}</option>
                <option value="unitPerRub">{c.currency} за рубли</option>
              </select>
            </label>
            <label>
              Единиц {c.fxDirection === "unitPerRub" ? "₽" : c.currency}
              <GroupedNumberInput
                min={1}
                value={c.fxUnits ?? 1}
                onValueChange={(v) => update("fxUnits", Number(v))}
              />
            </label>
            <label>
              Курс, {c.fxDirection === "unitPerRub" ? c.currency : "₽"}
              <GroupedNumberInput
                value={c.fxRate ?? ""}
                min={0}
                step="0.000001"
                onValueChange={(v) => update("fxRate", v ? Number(v) : undefined)}
              />
            </label>
            <label>
              Дата курса
              <input type="date" value={c.fxDate ?? ""} onChange={(e) => update("fxDate", e.target.value)} />
            </label>
            <label>
              Источник курса
              <input value={c.fxSource ?? ""} onChange={(e) => update("fxSource", e.target.value)} />
            </label>
          </>
        )}
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={!!c.checkedAmount}
            onChange={(e) => update("checkedAmount", e.target.checked)}
          />{" "}
          Сумма сверена с оригиналом
        </label>
      </div>
      <strong>Дополнительно нужны</strong>
      <div className="button-row">
        {["ТЗ", "Спецификация", "Приложение", "Допсоглашение", "Отзыв"].map((type) => (
          <label key={type} className="checkbox-row">
            <input
              type="checkbox"
              checked={!!c.requiredDocuments?.includes(type)}
              onChange={(e) =>
                update(
                  "requiredDocuments",
                  e.target.checked
                    ? [...(c.requiredDocuments ?? []), type]
                    : c.requiredDocuments?.filter((t) => t !== type),
                )
              }
            />
            {type}
          </label>
        ))}
      </div>
      <EvidenceBadge item={c} />
    </details>
  );
}
export function DocumentEvidenceFields({
  item: d,
  documents = [],
  currency,
  update,
}: {
  item: ContractDocument;
  documents?: ContractDocument[];
  currency?: string;
  update: (v: Partial<ContractDocument>) => void;
}) {
  const monetary = ["Акт", "УПД", "Платёж"].includes(d.type);
  const parts = d.allocations ?? [];
  const replaced = superseded({ documents }, d);
  const previous = documents.filter(
    (prev) => prev.id !== d.id && prev.type === d.type && prev.replacesId !== d.id,
  );
  const version = d.sha256?.slice(0, 8);
  const editPart = (i: number, patch: Partial<(typeof parts)[number]>) =>
    update({ allocations: parts.map((p, n) => (n === i ? { ...p, ...patch } : p)) });
  return (
    <>
      <label>
        Источник / пункт
        <input value={d.source ?? ""} onChange={(e) => update({ source: e.target.value })} />
      </label>
      <label>
        Номер задания
        <input value={d.assignmentId ?? ""} onChange={(e) => update({ assignmentId: e.target.value })} />
      </label>
      <label>
        Этап
        <input value={d.milestoneId ?? ""} onChange={(e) => update({ milestoneId: e.target.value })} />
      </label>
      <label>
        Сторона подписания
        <select
          value={d.signedBy ?? ""}
          onChange={(e) =>
            update({ signedBy: (e.target.value as ContractDocument["signedBy"]) || undefined })
          }
        >
          <option value="">Не подтверждена</option>
          <option value="customer">Заказчик</option>
          <option value="performer">Исполнитель</option>
          <option value="both">Обе стороны</option>
        </select>
      </label>
      <label>
        Основание проверки
        <select
          value={d.signature ?? ""}
          onChange={(e) =>
            update({ signature: (e.target.value as ContractDocument["signature"]) || undefined })
          }
        >
          <option value="">Не проверено</option>
          <option value="scan">Отметка на скане</option>
          <option value="edo">Сведения ЭДО</option>
          <option value="verified">Подпись проверена отдельно</option>
        </select>
      </label>
      {monetary && (
        <>
          <label>
            Номер документа
            <input
              value={d.documentNumber ?? ""}
              onChange={(e) => update({ documentNumber: e.target.value })}
            />
          </label>
          {previous.length > 0 && (
            <label>
              Взамен документа
              <select
                value={d.replacesId ?? ""}
                onChange={(e) => update({ replacesId: e.target.value || undefined })}
              >
                <option value="">Не заменяет</option>
                {previous.map((prev) => (
                  <option key={prev.id} value={prev.id}>
                    {prev.documentNumber || prev.name || prev.fileName || prev.id}
                  </option>
                ))}
              </select>
            </label>
          )}
          {isAct(d) && (
            <>
              <label>
                Дата подписи заказчика
                <input
                  type="date"
                  value={d.customerSignedAt ?? ""}
                  onChange={(e) => update({ customerSignedAt: e.target.value })}
                />
              </label>
              <label>
                Источник подтверждения подписи
                <input
                  value={d.signatureSource ?? ""}
                  onChange={(e) => update({ signatureSource: e.target.value })}
                />
              </label>
            </>
          )}
          <label>
            Дата документа
            <input
              type="date"
              value={d.actDate ?? ""}
              onChange={(e) => update({ actDate: e.target.value })}
            />
          </label>
          <label>
            Подтверждённая сумма, {currencyLabel(currency)}
            <GroupedNumberInput
              min={0}
              step="0.01"
              value={d.coveredAmount ?? ""}
              onValueChange={(v) => update({ coveredAmount: v ? Number(v) : undefined })}
            />
          </label>
          <details className="wide">
            <summary>Распределить по нескольким этапам ({parts.length})</summary>
            <p>Только по подтверждённой разбивке. Сумма частей должна совпасть с суммой документа.</p>
            {parts.map((p, i) => (
              <div className="form-grid" key={i}>
                <label>
                  ТЗ
                  <input
                    value={p.assignmentId}
                    onChange={(e) => editPart(i, { assignmentId: e.target.value })}
                  />
                </label>
                <label>
                  Этап
                  <input
                    value={p.milestoneId}
                    onChange={(e) => editPart(i, { milestoneId: e.target.value })}
                  />
                </label>
                <label>
                  Сумма
                  <GroupedNumberInput
                    value={p.amount}
                    min={0}
                    step=".01"
                    onValueChange={(v) => editPart(i, { amount: Number(v) })}
                  />
                </label>
                <button
                  type="button"
                  className="secondary small"
                  onClick={() => update({ allocations: parts.filter((_, n) => n !== i) })}
                >
                  Убрать часть
                </button>
              </div>
            ))}
            <button
              type="button"
              className="secondary small"
              onClick={() =>
                update({ allocations: [...parts, { assignmentId: "", milestoneId: "", amount: 0 }] })
              }
            >
              Добавить часть
            </button>
          </details>
        </>
      )}
      <label>
        Дата проверки файла
        <input
          type="date"
          value={d.verifiedAt ?? ""}
          disabled={!d.sha256}
          onChange={(e) =>
            update({
              verifiedAt: e.target.value,
              checkedHash: e.target.value ? d.sha256 : undefined,
              releaseApproved: false,
            })
          }
        />
        <small>Укажите после ручной сверки. Отметка на скане не подтверждает приёмку.</small>
      </label>
      {replaced ? (
        <small>Версия {version} заменена. Передача запрещена.</small>
      ) : (
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={!!d.releaseApproved && checkedDocument(d)}
            disabled={!checkedDocument(d)}
            onChange={(e) => update({ releaseApproved: e.target.checked })}
          />{" "}
          Разрешена передача этой версии файла {version}
        </label>
      )}
    </>
  );
}

export const initialFilters = {
  dateBasis: "endDate",
  from: "",
  to: "",
  industry: "",
  serviceType: "",
  contractRole: "",
  min: "",
  max: "",
  acts: "",
  permission: "",
  review: "",
  used: "",
  ready: "",
  filePermission: "",
  missing: "",
  verification: "",
};
export type Filters = typeof initialFilters;
export function matchEvidenceFilters(c: ContractData, f: Filters) {
  if (!matchesPeriod(c, f.dateBasis, f.from, f.to)) return false;
  if (f.min || f.max) {
    const value = experienceAmount(c, "full");
    if (
      value === null ||
      (f.min && value < Math.round(Number(f.min) * 100)) ||
      (f.max && value > Math.round(Number(f.max) * 100))
    )
      return false;
  }
  if (
    (f.industry && c.industry !== f.industry) ||
    (f.serviceType && c.serviceType !== f.serviceType) ||
    (f.contractRole && c.contractRole !== f.contractRole)
  )
    return false;
  if (
    (f.review && !!c.reviewAvailable !== (f.review === "yes")) ||
    (f.used && !!c.useInBids?.trim() !== (f.used === "yes"))
  )
    return false;
  const x = contractEvidence(c);
  if (
    (f.permission && x.fieldsAllowed !== (f.permission === "yes")) ||
    (f.filePermission && x.filesAllowed !== (f.filePermission === "yes"))
  )
    return false;
  if (
    (f.acts && x.accepted !== (f.acts === "yes")) ||
    (f.missing && x.complete === (f.missing === "yes")) ||
    (f.verification && x.needsCheck !== (f.verification === "yes"))
  )
    return false;
  return (
    !f.ready ||
    (
      {
        "Нужен документ": !x.complete,
        "Нужна проверка": x.needsCheck,
        "Нельзя раскрывать": !!x.deny.length,
        "Не подходит": !x.applicable,
        Готов: x.ready,
      } as Record<string, boolean>
    )[f.ready] === true
  );
}
export function ExperienceFilters({
  value: f,
  change,
  options,
  onReset,
}: {
  value: Filters;
  change: (v: Filters) => void;
  options: { industry: string[]; serviceType: string[]; contractRole: string[] };
  onReset: () => void;
}) {
  const labels = {
    from: "С",
    to: "По",
    industry: "Отрасль",
    serviceType: "Услуга",
    contractRole: "Роль",
    min: "Стоимость от",
    max: "Стоимость до",
    acts: "Приёмка подтверждена",
    permission: "Передача реквизитов",
    filePermission: "Передача нужных файлов",
    missing: "Нужен документ",
    verification: "Нужна проверка",
    review: "Отзыв",
    used: "Использован ранее",
    ready: "Готовность",
  };
  const active = (Object.keys(labels) as (keyof typeof labels)[]).filter((key) => f[key]);
  const invalid = (f.from && f.to && f.from > f.to) || (f.min && f.max && Number(f.min) > Number(f.max));
  const optionsByKey = {
    ...options,
    filePermission: ["yes", "no"],
    missing: ["yes", "no"],
    verification: ["yes", "no"],
    acts: ["yes", "no"],
    permission: ["yes", "no"],
    review: ["yes", "no"],
    used: ["yes", "no"],
    ready: ["Готов", "Нужен документ", "Нужна проверка", "Нельзя раскрывать", "Не подходит"],
  };
  function period(months: number) {
    const now = new Date();
    const first = new Date(Date.UTC(now.getFullYear(), now.getMonth() - months, 1));
    const maxDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
    first.setUTCDate(Math.min(now.getDate(), maxDay));
    change({
      ...f,
      from: first.toISOString().slice(0, 10),
      to: new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10),
    });
  }
  const caption = (v: string) => (v === "yes" ? "Да" : v === "no" ? "Нет" : v);
  return (
    <section className="experience-filters">
      <div className="button-row">
        <select
          aria-label="Основание даты"
          value={f.dateBasis}
          onChange={(e) => change({ ...f, dateBasis: e.target.value })}
        >
          {Object.entries(dateNames).map(([v, label]) => (
            <option key={v} value={v}>
              {label}
            </option>
          ))}
        </select>
        {[12, 24, 36].map((n) => (
          <button type="button" className="secondary small" key={n} onClick={() => period(n)}>
            {n} мес.
          </button>
        ))}
        <details className="experience-more">
          <summary>Фильтры ({active.length})</summary>
          <div className="form-grid">
            {(["from", "to"] as const).map((key) => (
              <label key={key}>
                {labels[key]}
                <input
                  type="date"
                  value={f[key] ?? ""}
                  onChange={(e) => change({ ...f, [key]: e.target.value })}
                />
              </label>
            ))}
            {(["min", "max"] as const).map((key) => (
              <label key={key}>
                {labels[key]}, ₽
                <GroupedNumberInput
                  value={f[key]}
                  min={0}
                  step="0.01"
                  onValueChange={(v) => change({ ...f, [key]: v })}
                />
              </label>
            ))}
            {(Object.keys(optionsByKey) as (keyof typeof optionsByKey)[]).map((key) => (
              <label key={key}>
                {labels[key]}
                <select value={f[key] ?? ""} onChange={(e) => change({ ...f, [key]: e.target.value })}>
                  <option value="">Все</option>
                  {optionsByKey[key].map((v) => (
                    <option key={v} value={v}>
                      {caption(v)}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          </div>
        </details>
        {active.map((key) => (
          <button
            type="button"
            className="secondary small"
            key={key}
            onClick={() => change({ ...f, [key]: "" })}
          >
            {labels[key]} · {caption(f[key])} ×
          </button>
        ))}
        <button type="button" className="secondary small" onClick={onReset}>
          Сбросить все
        </button>
      </div>
      {invalid && (
        <p role="alert" className="field-error">
          Нижняя граница больше верхней. Проверьте сумму или даты.
        </p>
      )}
    </section>
  );
}
