import { useState } from "react";
import { formatMoney } from "./money";
import { title } from "./selection";
import type { ContractResult } from "./types";
import type { ChartPdfPanel } from "../../lib/chartPdf";

import { cardAmounts } from "./cardAmounts";

export function currencyPanel(contracts: ContractResult[], restricted: boolean): ChartPdfPanel {
  return {
    kind: "table",
    title: "Договоры без валюты",
    subtitle: "Суммы из карточек приведены для сверки. Общий итог не рассчитан.",
    heading: "Договор и заказчик",
    keys: [
      { key: "price", label: "Цена из карточки", color: "#3458ca" },
      { key: "paid", label: "Оплачено по карточке", color: "#058580" },
    ],
    rows: contracts.filter((c) => !c.excluded).map((c) => ({
      label: [title(c), c.record.payload.customer].filter(Boolean).join(" · "),
      values: cardAmounts(c, restricted),
    })),
    format: (n) => formatMoney(n, ""),
  };
}

export function CurrencyReview({ contracts, open, meeting }: {
  contracts: ContractResult[];
  open: (id: string) => void;
  meeting: boolean;
}) {
  const [limit, setLimit] = useState(20);
  const rows = contracts.filter((c) => !c.excluded);
  return (
    <section className="pay-box" aria-label="Сверка валюты">
      <h3>Договоры без валюты · {rows.length}</h3>
      <p>Пока валюта не указана, нельзя рассчитать общий итог и построить графики.
        {!meeting && " Откройте договор и проверьте его условия в режиме редактора."}</p>
      <div className="pay-scroll">
        <table className="pay-table pay-review">
          <thead><tr>
            <th>Договор и заказчик</th>
            {!meeting && <><th className="num">Цена из карточки</th><th className="num">Оплачено по карточке</th></>}
          </tr></thead>
          <tbody>{rows.slice(0, limit).map((c) => {
            const values = cardAmounts(c, meeting);
            return (
              <tr key={c.id}>
                <td><button className="pay-text" onClick={() => open(c.id)}>
                  {[title(c), c.record.payload.customer].filter(Boolean).join(" · ")}
                </button></td>
                {!meeting && <>
                  <td className="num">{formatMoney(values.price, "")}</td>
                  <td className="num">{formatMoney(values.paid, "")}</td>
                </>}
              </tr>
            );
          })}</tbody>
        </table>
      </div>
      {limit < rows.length && <button className="secondary small" onClick={() => setLimit(limit + 20)}>Показать ещё</button>}
    </section>
  );
}
