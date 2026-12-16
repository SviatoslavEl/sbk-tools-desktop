import { useState, type ReactNode } from "react";
import { Dialog } from "../../components/Dialog";
import { createBackup, type StoredRecord } from "../../lib/storage";
import type { StaffData } from "../staff/types";
import type { ContractData } from "./types";
import "./registry.css";

type ExportSource =
  | { module: "staff"; records: readonly StoredRecord<StaffData>[] }
  | { module: "contract-experience"; records: readonly StoredRecord<ContractData>[] };

type ExportMenuProps = ExportSource & { readOnly: boolean; children: ReactNode };

export function RegistryExportMenu(props: ExportMenuProps) {
  const [open, setOpen] = useState(false);
  return <>
    <button className="secondary" type="button" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
      Экспорт ({props.records.length})
    </button>
    {open && <RegistryExportDialog {...props} onClose={() => setOpen(false)} />}
  </>;
}

export function RegistryExportDialog({ module, records, readOnly, children, onClose }: ExportMenuProps & { onClose: () => void }) {
  const [transferring, setTransferring] = useState(false);
  const staff = module === "staff";
  const restricted = records.filter(({ payload }) => !payload.disclosureAllowed).length;
  const transfer = async () => {
    setTransferring(true);
    try {
      const result = await createBackup(module);
      window.alert(`Пакет переноса создан: ${result.fileName}`);
    } catch (reason) {
      window.alert(`Не удалось создать пакет: ${String(reason)}`);
    } finally {
      setTransferring(false);
    }
  };

  return <Dialog
    title={staff ? "Экспорт кадров" : "Экспорт договоров"}
    description={records.length
      ? "Проверьте разрешения на раскрытие."
      : "Отметьте нужные строки в реестре."}
    onClose={onClose}
    closeDisabled={transferring}
    width="536px"
  >
    <div className="dialog-body registry-export-menu">
      {records.length > 0 && <details className="registry-export-contents">
        <summary>Записи и вложения ({records.length}){restricted > 0 && <span>Без разрешения на раскрытие · {restricted}</span>}</summary>
        <ul tabIndex={0} aria-label="Отмеченные записи и вложения">
          {records.map(({ id, payload }) => <li key={id}>
            <strong>{"fullName" in payload ? payload.fullName : `${payload.number} · ${payload.customer}`}</strong>
            {!payload.disclosureAllowed && <span className="registry-export-warning"> · раскрытие не разрешено</span>}
            <small>{payload.documents?.filter((item) => item.relativePath).map((item) => item.fileName || item.name || item.type).join("; ") || "Файлы не приложены"}</small>
          </li>)}
        </ul>
      </details>}
      <div className="button-row" role="group" aria-label="Выгрузить только отмеченные записи">{children}</div>
      {!readOnly && <details className="registry-export-transfer">
        <summary>Перенос всего раздела</summary>
        <p>В пакет войдут {staff ? "все кадровые карточки" : "все договоры"}, включая архив, историю и вложения. Выбор строк не ограничивает полный перенос.</p>
        <button className="secondary small" type="button" disabled={transferring} onClick={() => void transfer()}>
          {transferring ? "Создаём пакет…" : "Создать пакет переноса раздела"}
        </button>
      </details>}
    </div>
  </Dialog>;
}
