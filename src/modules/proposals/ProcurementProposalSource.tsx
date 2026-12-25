import { useState } from "react";
import { Dialog } from "../../components/Dialog";
import { groupNumberText } from "../../components/GroupedNumberInput";
import type { ProcurementData } from "../procurement/types";
import type { ProposalData } from "./types";
import { procurementProposalPrices, proposalFromProcurement } from "./sources";

interface Props {
  data: ProcurementData;
  recordId: string;
  onClose: () => void;
  onCreate: (proposal:ProposalData) => void;
  onReview?: (sourceId:string, field:string) => void;
}

export function ProcurementProposalSource({ data, recordId, onClose, onCreate, onReview }: Props) {
  const options = procurementProposalPrices(data);
  const chosen = options.filter(row=>row.selected);
  const [sourceId, setSourceId] = useState(chosen.length === 1 ? chosen[0].id : "");
  const [error, setError] = useState("");
  const [confirmLoss, setConfirmLoss] = useState(false);
  const selected = options.find(option=>option.id === sourceId);
  const loss = selected?.available && selected.loss;
  const hasAvailable = options.some(option=>option.available);
  const create = () => {
    if (loss && !confirmLoss) return;
    try { onCreate(proposalFromProcurement(data,sourceId,recordId)); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  };
  return <Dialog title="Цена для коммерческого предложения" onClose={onClose} width="620px">
    <div className="dialog-body">
      <p>Закупка «{data.name}». Проверьте источник итоговой цены. НМЦ и внутренние затраты в КП не переносятся.</p>
      <label>Источник
        <select value={sourceId} disabled={!hasAvailable} onChange={(event) => {
          setSourceId(event.target.value); setConfirmLoss(false); setError("");
        }}>
          <option value="">Выберите источник</option>
          {options.map(option => <option key={option.id} value={option.id} disabled={!option.available}>
            {option.label} — {option.available ? groupNumberText(option.gross) + " ₽" + (option.loss ? " · ниже затрат" : "") : "требует проверки"}
          </option>)}
        </select>
      </label>
      {!hasAvailable && <p>Нет готовых источников цены. Исправьте сценарий или добавьте проверенный расчёт.</p>}
      {options.map(option => !option.available && <div className="notice warning" key={option.id}>
        {onReview ? <button className="secondary small" type="button" onClick={()=>onReview(option.id, option.field)}>Открыть · {option.label}</button>
          : <strong>{option.label}</strong>}
        <span>{option.issue}</span>
      </div>)}
      {loss && <label className="checkbox-row">
        <input type="checkbox" checked={confirmLoss} onChange={event=>setConfirmLoss(event.target.checked)} />
        Подтверждаю перенос цены ниже рассчитанных затрат в черновик КП.
      </label>}
      {error && <p role="alert">{error}</p>}
    </div>
    <footer className="dialog-actions">
      <button className="secondary" type="button" onClick={onClose}>Отмена</button>
      <button className="primary" disabled={!selected?.available || Boolean(loss && !confirmLoss)} type="button" onClick={create}>Создать черновик КП</button>
    </footer>
  </Dialog>;
}
