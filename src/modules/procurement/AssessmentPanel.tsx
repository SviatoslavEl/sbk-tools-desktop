import { StaffProofFields } from "./StaffProofFields";
import type { LiveStaff } from "./staffProof";
import { ExperienceRuleFields } from "./ExperienceRuleFields";
import { useEffect, useState } from "react";
import { eligibleLicense } from "../contracts/evidence";
import { readContractWorkspace } from "../../lib/storage";
import { GroupedNumberInput } from "../../components/GroupedNumberInput";
import type { CompanyCard, CompanyDirectoryData } from "../contracts/companies";
import {
  assessment,
  criterion,
  defaultRule,
  routeBarriers,
  type Rule,
} from "./assessment";
import { scenarioFinancials } from "./domain";
import { newestProcurementDocuments } from "./participationCoverage";
import type { ProcurementData, ProcurementRequirement } from "./types";
import type { ProcurementSection } from "./workflow";

type Props = {
  liveStaff?:LiveStaff, liveContracts?:import("./assessment").LiveContracts;
  item: ProcurementData;
  navigate: (tab: ProcurementSection) => void;
};
export function Applicant({
  item,
  change,
}: {
  item: ProcurementData;
  change: (p: ProcurementData) => void;
}) {
  const [firms, set] = useState<CompanyCard[]>([]);
  const [error, warn] = useState(false);
  useEffect(() => {
    let live = true;
    void readContractWorkspace<unknown, CompanyDirectoryData>()
      .then((s) => {
        if (live)
          set(
            (s.directory?.companies ?? []).filter(
              (c) => c.scope === "internal" && !c.archived && !c.accessDenied,
            ),
          );
      })
      .catch(() => {
        if (live) warn(true);
      });
    return () => {
      live = false;
    };
  }, []);
  return (
    <label className="wide">
      Юрлицо участника
      <select
        value={item.applicantId || ""}
        onChange={(e) => {
          const c = firms.find((c) => c.id === e.target.value);
          change({ ...item, applicantId: c?.id, applicantName: c?.name });
        }}
      >
        <option value="">Не выбрано</option>
        {item.applicantId && !firms.some((c) => c.id === item.applicantId) && (
          <option value={item.applicantId}>Требует сверки с реестром</option>
        )}
        {firms.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name} · {c.inn || c.id}
          </option>
        ))}
      </select>
      {error && (
        <small role="alert">
          Справочник недоступен. Повторите проверку позже.
        </small>
      )}
    </label>
  );
}

export function DecisionSummary({ item, navigate, liveStaff, liveContracts }: Props) {
  const a = assessment(item,liveStaff,liveContracts);
  const known = item.goNoGoCriteria.some((c) => c.status !== "Не оценено");
  const scenario =
    item.participationScenarios.find((s) => s.selected) ??
    item.participationScenarios[0];
  let profit = "Затраты уточняются";
  try {
    if (scenario?.customerPriceGross)
      profit =
        "Прибыль " +
        scenarioFinancials(scenario).profit.toLocaleString("ru-RU") +
        " ₽";
  } catch {
    /* details on price tab */
  }
  return (
    <div className="bid-summary">
      <button type="button" onClick={() => navigate("s2:requirements")}>
        <small>Допуск · {item.applicantName || "укажите юрлицо"}</small>
        <b>{a.admission}</b>
      </button>
      <button type="button" onClick={() => navigate("s2:requirements")}>
        <small>Баллы комиссии{a.preliminary ? " · предварительно" : ""}</small>
        <b>
          {a.max
            ? a.points +
              " + цена до " +
              a.price +
              " · потолок " +
              a.ceiling +
              " из " +
              a.max
            : "Методика не задана"}
        </b>
      </button>
      <button
        type="button"
        onClick={() => navigate("s2:participation-coverage")}
      >
        <small>Выполнение · варианты</small>
        <b>
          Уточнить{" "}
          {
            a.rows.filter((x) => x.r.kind === "execution" && !x.confirmed)
              .length
          }{" "}
          · препятствий {a.blockers.length}
        </b>
      </button>
      <button type="button" onClick={() => navigate("s2:finance")}>
        <small>Экономика · {scenario?.name || "нет сценария"}</small>
        <b>{profit}</b>
      </button>
      <button type="button" onClick={() => navigate("s2:decision")}>
        <small>{item.status} · внутренняя оценка</small>
        <b>
          {item.goNoGoDecision.requiresReview
            ? "Пересмотреть решение"
            : known || item.goNoGoDecision.decidedAt
              ? item.goNoGoDecision.confirmed
              : "Оценка не заполнена"}
        </b>
      </button>
      {a.pending.filter(x=>x.row.evidenceKind==="Сотрудник").map(x=><span className="notice warning" key={x.row.id}>{x.row.text} · {x.reason}</span>)}
      {a.blockers.map((x) => (
        <span className="notice error" key={x.row.id}>
          {x.row.text} · {x.reason} {x.row.statusBasis}
        </span>
      ))}
    </div>
  );
}

export function RuleEditor({
  liveStaff, liveContracts,
  item,
  row,
  change,
  select,
}: {
  item: ProcurementData;
  row: ProcurementRequirement;
  liveStaff?:LiveStaff, liveContracts?:import("./assessment").LiveContracts;
  change: (patch: Partial<ProcurementRequirement>) => void;
  select?: (q: string) => void;
}) {
  const x = criterion(item, row, liveStaff,liveContracts),
    r = row.rule ?? defaultRule();
  const [licenseMessage, notify] = useState("");
  const [checking, verify] = useState(false);
  async function checkLicense() {
    verify(true);
    try {
      const company = (
        await readContractWorkspace<unknown, CompanyDirectoryData>()
      ).directory?.companies.find(
        (c) => c.id === item.applicantId && c.scope === "internal",
      );
      const license = company?.documents?.find((d) =>
        eligibleLicense(
          { ...company, documents: [d] },
          item.applicantId || "",
          r.licenseScope || "",
          (r.licensePoints || "")
            .split(";")
            .map((s) => s.trim())
            .filter(Boolean),
          x.control,
        ),
      );
      if (!license || !company) {
        patch({ license: undefined });
        notify(
          "Совпадение не подтверждено. Проверьте владельца, вид работ, пункты, дату и файл в справочнике.",
        );
        return;
      }
      patch({
        license: {
          owner: company.id,
          date: x.control,
          scope: r.licenseScope || "",
          points: r.licensePoints || "",
          id: license.id,
          sha256: license.sha256,
        },
      });
      notify("Лицензия найдена. Сверьте основание перед подтверждением.");
    } catch {
      notify("Нет доступа к справочнику. Выполните проверку позже.");
    } finally {
      verify(false);
    }
  }
  const patch = (u: Partial<Rule>) =>
    change({
      rule: {
        ...r,
        ...u,
        reviewedText: undefined,
        reviewedApplicant: undefined,
      },
      ...(row.status === "Подтверждено"
        ? { status: "Требует уточнения" as const }
        : {}),
    });
  const number = (
    field:
      | "max"
      | "threshold"
      | "possible"
      | "perUnit"
      | "requiredCount"
      | "decimals",
    title: string,
  ) => (
    <label>
      {title}
      <GroupedNumberInput
        min={0}
        value={r[field] ?? ""}
        onValueChange={(v) =>
          patch({ [field]: v === "" ? undefined : Number(v) })
        }
      />
    </label>
  );
  return (
    <details className="bid-rule">
      <summary>
        Методика комиссии · {x.reason}{" "}
        {x.max > 0 && " · " + x.points + " из " + x.max}
      </summary>
      <div className="form-grid">
        <label>
          Назначение
          <select
            value={r.kind}
            onChange={(e) => patch({ kind: e.target.value as Rule["kind"] })}
          >
            <option value="admission">Допуск</option>
            <option value="points">Неценовые баллы</option>
            <option value="price">Цена конкурентов</option>
            <option value="execution">Выполнение</option>
          </select>
        </label>
        <label>
          Кто обязан выполнить
          <select
            value={r.who}
            onChange={(e) => patch({ who: e.target.value as Rule["who"] })}
          >
            <option value="applicant">Сам участник</option>
            <option value="team">Команда</option>
            <option value="partner">Допустим партнёр</option>
          </select>
        </label>
        <label>
          Когда
          <select
            value={r.when}
            onChange={(e) => patch({ when: e.target.value as Rule["when"] })}
          >
            <option value="submission">При подаче</option>
            <option value="award">При заключении договора</option>
            <option value="start">К началу работ</option>
          </select>
        </label>
        <label>
          Контрольная дата
          <input
            type="date"
            value={x.control}
            onChange={(e) => patch({ controlDate: e.target.value })}
          />
        </label>
        <label>
          Версия источника
          <select
            value={r.sourceVersion ?? ""}
            onChange={(e) => patch({ sourceVersion: e.target.value })}
          >
            <option value="">Ссылка в поле источника</option>
            {newestProcurementDocuments(item).map((v) => (
              <option key={v.versionId} value={v.versionId}>
                {v.fileName} · {v.sha256.slice(0, 8)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Пункт, лист, ячейка
          <input
            value={r.locator ?? ""}
            onChange={(e) => patch({ locator: e.target.value })}
          />
        </label>
        {r.sourceVersion && (
          <div className="wide">
            {item.documentVersions
              .find((v) => v.versionId === r.sourceVersion)
              ?.fragments.filter(
                (f) => !r.locator || f.locator.includes(r.locator),
              )
              .slice(0, 4)
              .map((f) => (
                <p key={f.id}>
                  {f.locator} · {f.text.slice(0, 420)}
                </p>
              ))}
          </div>
        )}
        {(r.kind === "points" || r.kind === "price") &&
          number("max", "Максимум с весом")}
        {r.kind === "points" && (
          <>
            <label>
              Формула
              <select
                value={r.method}
                onChange={(e) =>
                  patch({ method: e.target.value as Rule["method"], ...(e.target.value==="scale" ? {scaleMode:r.scaleMode??"threshold"} : {}) })
                }
              >
                <option value="unknown">Нужно уточнить</option>
                <option value="threshold">Порог</option>
                <option value="proportion">Пропорция до максимума</option>
                <option value="scale">Шкала</option>
                <option value="manual">Баллы вручную с обоснованием</option>
              </select>
            </label>
            <label>
              Единица
              <input
                value={r.unit ?? ""}
                onChange={(e) => patch({ unit: e.target.value })}
              />
            </label>
            {r.method==="scale" && <label>Условие начисления
              <select value={r.scaleMode??(r.threshold==null&&!r.strict?"standalone":"")} onChange={e=>patch({scaleMode:e.target.value as Rule["scaleMode"]})}>
                <option value="" disabled>Уточните методику</option>
                <option value="threshold">Сначала обязательный порог</option>
                <option value="standalone">Только шкала, без порога суммы</option>
              </select>
              <small>{x.scaleExplanation}</small>
            </label>}
            {r.method === "scale" && (
              <label>
                Шкала (порог:балл)
                <input
                  value={r.scale ?? ""}
                  placeholder="1:5;3:10"
                  onChange={(e) => patch({ scale: e.target.value })}
                />
              </label>
            )}
            {r.method !== "manual" && (
              <>
                {number("requiredCount", "Минимум единиц")}
                {number("perUnit", "Минимум по каждой единице")}
                {(r.method!=="scale"||r.scaleMode==="threshold") && <>{number("threshold", "Порог суммы")}
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={!!r.strict}
                    onChange={(e) => patch({ strict: e.target.checked })}
                  />
                  Строго больше
                </label></>}
              </>
            )}
            {row.evidenceKind!=="Опыт" && <label className="wide">
              {r.method === "manual"
                ? "Баллы по обоснованию"
                : "Значения по единицам через точку с запятой"}
              <input
                value={r.facts ?? ""}
                onChange={(e) => patch({ facts: e.target.value })}
              />
            </label>}
            {r.method !== "manual" && (
              <>
                <label>
                  Начало периода
                  <input
                    type="date"
                    value={r.periodFrom ?? ""}
                    onChange={(e) => patch({ periodFrom: e.target.value })}
                  />
                </label>
                <label>
                  Конец периода
                  <input
                    type="date"
                    value={r.periodTo ?? ""}
                    onChange={(e) => patch({ periodTo: e.target.value })}
                  />
                </label>
                {(r.periodFrom || r.periodTo) && (
                  <label className="wide" hidden={row.evidenceKind==="Опыт"}>
                    Даты по единицам в том же порядке (ГГГГ-ММ-ДД через точку с
                    запятой)
                    <input
                      value={r.dates ?? ""}
                      onChange={(e) => patch({ dates: e.target.value })}
                    />
                    <small>Без даты единица в период не засчитывается</small>
                  </label>
                )}
              </>
            )}
            {number("decimals", "Знаков после запятой (0–4)")}
            {number("possible", "Дополнительно при выполнении условий")}
          </>
        )}
        {row.evidenceKind==="Опыт" && <ExperienceRuleFields rule={r} patch={patch} />}
        {row.evidenceKind === "Лицензия" && r.who === "applicant" && (
          <>
            <label>
              Лицензируемая деятельность
              <input
                value={r.licenseScope ?? ""}
                onChange={(e) =>
                  patch({ licenseScope: e.target.value, license: undefined })
                }
              />
            </label>
            <label>
              Пункты через точку с запятой
              <input
                value={r.licensePoints ?? ""}
                onChange={(e) =>
                  patch({ licensePoints: e.target.value, license: undefined })
                }
              />
            </label>
            <button
              type="button"
              className="secondary"
              disabled={
                checking || !item.applicantId || !x.control || !r.licenseScope
              }
              onClick={() => void checkLicense()}
            >
              Сверить лицензию участника
            </button>
            <small role="status">
              {licenseMessage || "Укажите юрлицо, дату и деятельность"}{" "}
              {r.license &&
                "· проверенный файл " + r.license.sha256.slice(0, 12)}
            </small>
          </>
        )}
        <label className="wide">
          Методика и основание оценки
          <input
            value={row.statusBasis}
            onChange={(e) => change({ statusBasis: e.target.value })}
          />
        </label>
        {row.mandatory && (
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={r.outcome === "fail"}
              onChange={(e) =>
                patch({ outcome: e.target.checked ? "fail" : "pending" })
              }
            />
            Несоответствие установлено по источнику
          </label>
        )}
      </div>
      {x.experience && <p>По актам до порогов · {x.experience.result.beforeThreshold?.toLocaleString("ru-RU")??"уточните"} ₽.
        К зачёту · {x.eligible} ед., {x.sum.toLocaleString("ru-RU")} ₽.
        {[...x.experience.result.reasons].map(([id,reasons])=><small key={id}>{item.experience.find(l=>l.sourceId===id)?.title} · {reasons.join(" ")}</small>)}</p>}
      {row.evidenceKind==="Сотрудник" ? <StaffProofFields item={item} row={row} patch={patch}/> : (row.evidenceKind==="Опыт"?item.experience:[...item.experience, ...item.team, ...item.calculations]).map((link) => (
        <label key={link.id} className="checkbox-row">
          <input
            type="checkbox"
            checked={r.proofIds?.includes(link.id) ?? false}
            onChange={(e) =>
              patch({
                proofIds: e.target.checked
                  ? [...(r.proofIds ?? []), link.id]
                  : r.proofIds?.filter((id) => id !== link.id),
              })
            }
          />
          {link.title} · снимок от {link.capturedAt.slice(0, 10)}
        </label>
      ))}
      <p>
        {row.source || r.locator || "Источник не указан"} →{" "}
        {row.evidence || "проверить доказательства"} → {x.eligible} ед. · сумма{" "}
        {Number.isFinite(x.sum)
          ? x.sum.toLocaleString("ru-RU")
          : "проверьте ввод"}{" "}
        → {x.points} из {x.max} · условно +{x.possible} · потери {x.loss}
      </p>
      <p>
        {x.reason} · {row.responsible || "Назначьте ответственного"} ·{" "}
        {row.internalDeadline || "назначьте срок"}
      </p>
      {select && (
        <button
          className="secondary small"
          type="button"
          onClick={() => select(row.text)}
        >
          Подобрать опыт и команду
        </button>
      )}
    </details>
  );
}
export function Scenarios({ item, liveStaff, liveContracts }: { item: ProcurementData; liveStaff?:LiveStaff, liveContracts?:import("./assessment").LiveContracts }) {
  return (
    <details className="bid-rule">
      <summary>Срок привлечения команды и препятствия</summary>
      {(["own", "hire", "subcontract", "collective", "entity"] as const).map(
        (v, i) => (
          <div key={v}>
            <strong>
              {
                [
                  "Сами",
                  "Найм",
                  "Субподряд",
                  "Коллективная подача",
                  "Другое юрлицо",
                ][i]
              }
            </strong>
            {routeBarriers(item, v, liveStaff,liveContracts).map((b, j) => (
              <p key={j}>
                {b.text} · {b.action}
              </p>
            ))}
          </div>
        ),
      )}
    </details>
  );
}
