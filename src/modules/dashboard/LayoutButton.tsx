import { useState, type PointerEvent } from "react";
import { Dialog } from "../../components/Dialog";
import { ToolIcon } from "../../components/ToolIcon";
import { DashboardIcon } from "./DashboardIcon";
import {
  blockTitles,
  hasItems,
  itemTitles,
  moveBlock,
  standardLayout,
  dashboardLayoutKey,
  type BlockId,
  type DashboardLayout,
  type GroupId,
} from "./layout";
import "./layout.css";

const icons = {
  payments: <ToolIcon name="payments" />,
  tasks: <DashboardIcon name="queue" />,
  registries: <ToolIcon name="dashboard" />,
  shortcuts: <DashboardIcon name="actions" />,
  alerts: <DashboardIcon name="warning" />,
  storage: <ToolIcon name="folder" />,
  calendar: <DashboardIcon name="upcoming" />,
};

interface Props {
  layout: DashboardLayout;
  onApply: (next: DashboardLayout) => void;
}

export function LayoutButton(props: Props) {
  const [open, setOpen] = useState(false);
  return (
    <div data-workspace-viewer-allowed data-network-offline-allowed>
      <button
        type="button"
        className="secondary home-layout-trigger"
        title="Настроить главную"
        aria-label="Настроить главную"
        aria-haspopup="dialog"
        onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true });
          setOpen(true);
        }}
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path d="M3 7h3m5 0h10M3 17h10m5 0h3" />
          <circle cx="8.5" cy="7" r="2.5" />
          <circle cx="15.5" cy="17" r="2.5" />
        </svg>
        <span>Настроить</span>
      </button>
      {open && <LayoutEditor {...props} close={() => setOpen(false)} />}
    </div>
  );
}

function LayoutEditor({ layout, onApply, close }: Props & { close: () => void }) {
  const [draft, setDraft] = useState(layout);
  const [expanded, setExpanded] = useState<GroupId>();
  const [drag, setDrag] = useState<{ id: BlockId; target: number }>();
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const visible = draft.order.filter((id) => !draft.hidden.includes(id));
  const empty = visible.find((id) => hasItems(id) && !draft.items[id].length);
  const warning = !visible.length
    ? "Оставьте хотя бы один блок."
    : empty
      ? "Выберите хотя бы одну карточку в блоке «" + blockTitles[empty] + "» или скройте его."
      : "";

  const apply = () => {
    if (warning) return;
    try {
      localStorage.setItem(dashboardLayoutKey, JSON.stringify(draft));
    } catch {
      setError("Не удалось сохранить вид главной на этом компьютере. Проверьте свободное место и повторите попытку.");
      return;
    }
    onApply(draft);
    close();
  };

  function move(id: BlockId, to: number) {
    setDraft(moveBlock(draft, id, to));
    setNotice(blockTitles[id] + " · позиция " + (to + 1) + " из " + draft.order.length);
  }

  function toggle(id: BlockId, checked: boolean) {
    if (!checked && expanded === id) setExpanded(undefined);
    const items =
      hasItems(id) && !draft.items[id].length ? { ...draft.items, [id]: standardLayout.items[id] } : draft.items;
    setDraft({ ...draft, items, hidden: checked ? draft.hidden.filter((key) => key !== id) : [...draft.hidden, id] });
    setNotice("");
  }

  function toggleItem(id: GroupId, key: string, checked: boolean) {
    const current = draft.items[id];
    const next = Object.keys(itemTitles[id]).filter((item) => (item === key ? checked : current.includes(item)));
    setDraft({ ...draft, items: { ...draft.items, [id]: next } });
  }

  function dragMove(event: PointerEvent<HTMLSpanElement>) {
    if (!drag || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const { clientX, clientY } = event;
    const list = event.currentTarget.closest(".home-editor-list");
    if (!list) return;
    const bounds = list.getBoundingClientRect();
    if (clientY < bounds.top + 22) list.scrollTop -= 12;
    if (clientY > bounds.bottom - 22) list.scrollTop += 12;
    // Also accept a drop in the space between rows, where the insertion line is shown.
    let target = -1;
    if (clientX >= bounds.left && clientX <= bounds.right && clientY >= bounds.top && clientY <= bounds.bottom) {
      const rows = [...list.querySelectorAll<HTMLElement>("[data-home-row]")];
      target = rows.findIndex((row) => row.getBoundingClientRect().bottom + 3 >= clientY);
      if (target < 0) target = rows.length - 1;
    }
    if (target !== drag.target) setDrag({ ...drag, target });
  }

  return (
    <Dialog
      title="Настроить главную"
      width="600px"
      onClose={close}
      description="Выберите блоки и перетащите их за точки или используйте стрелки."
    >
      <div className="home-editor-list">
        {draft.order.map((id, index) => {
          const label = blockTitles[id];
          const shown = visible.includes(id);
          const isOpen = expanded === id;
          const destination = drag?.target === index && drag.id !== id;
          const marker = destination ? (index < draft.order.indexOf(drag.id) ? " before" : " after") : "";
          return (
            <div
              key={id}
              data-home-row={index}
              className={
                "home-editor-block" +
                (shown ? "" : " off") +
                (isOpen ? " expanded" : "") +
                (drag?.id === id ? " moving" : "") +
                marker
              }
            >
              <div className="home-editor-row">
                <span
                  className="home-grip"
                  title="Перетащить блок"
                  aria-hidden="true"
                  onPointerDown={(event) => {
                    if (!event.isPrimary || event.button !== 0) return;
                    event.preventDefault();
                    event.currentTarget.setPointerCapture(event.pointerId);
                    setDrag({ id, target: index });
                  }}
                  onPointerMove={dragMove}
                  onPointerUp={() => {
                    if (drag && drag.target >= 0 && drag.target !== index) move(id, drag.target);
                    setDrag(undefined);
                  }}
                  onLostPointerCapture={() => setDrag(undefined)}
                >
                  <svg width="12" height="18" viewBox="0 0 12 18" fill="currentColor">
                    {[3, 9, 15].map((y) => (
                      <g key={y}>
                        <circle cx="3" cy={y} r="1.45" />
                        <circle cx="9" cy={y} r="1.45" />
                      </g>
                    ))}
                  </svg>
                </span>
                <span className={"home-block-icon " + id}>{icons[id]}</span>
                {shown && hasItems(id) ? (
                  <button
                    className="home-item-toggle"
                    type="button"
                    aria-expanded={isOpen}
                    aria-label={"Карточки блока «" + label + "»"}
                    onClick={() => setExpanded(isOpen ? undefined : id)}
                  >
                    <span>{label}</span>
                    <small>
                      {draft.items[id].length} из {Object.keys(itemTitles[id]).length}
                    </small>
                    <ToolIcon name="chevron-right" width={14} height={14} />
                  </button>
                ) : (
                  <label className="home-row-title" htmlFor={"home-show-" + id}>
                    {label}
                  </label>
                )}
                {([-1, 1] as const).map((step) => {
                  const direction = step < 0 ? "выше" : "ниже";
                  return (
                    <button
                      type="button"
                      className={"home-move " + (step < 0 ? "up" : "down")}
                      key={step}
                      title={"Переместить " + direction}
                      aria-label={"Переместить «" + label + "» " + direction}
                      disabled={index + step < 0 || index + step >= draft.order.length}
                      onClick={(event) => {
                        const row = event.currentTarget.closest("[data-home-row]");
                        move(id, index + step);
                        requestAnimationFrame(() => row?.scrollIntoView({ block: "nearest" }));
                      }}
                    >
                      <ToolIcon name="chevron-right" width={16} height={16} />
                    </button>
                  );
                })}
                <label className="home-switch">
                  <input
                    type="checkbox"
                    role="switch"
                    id={"home-show-" + id}
                    checked={shown}
                    aria-label={label}
                    onChange={(event) => toggle(id, event.currentTarget.checked)}
                  />
                  <span aria-hidden="true" />
                </label>
              </div>
              {shown && isOpen && hasItems(id) && (
                <div className="home-item-options" role="group" aria-label={label}>
                  {Object.entries(itemTitles[id]).map(([key, title]) => (
                    <label key={key}>
                      <input
                        type="checkbox"
                        checked={draft.items[id].includes(key)}
                        onChange={(event) => toggleItem(id, key, event.currentTarget.checked)}
                      />
                      {title}
                    </label>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
      <div className="home-editor-info" role="status">
        {error || warning ? (
          <strong>{error || warning}</strong>
        ) : (
          notice || "Настройки сохраняются только в вашем профиле на этом компьютере."
        )}
      </div>
      <footer className="dialog-actions home-editor-footer">
        <button
          type="button"
          className="link-button"
          onClick={() => {
            setDraft(standardLayout);
            setExpanded(undefined);
            setError("");
            setNotice("Стандартный вид выбран. Нажмите «Сохранить», чтобы применить его.");
          }}
        >
          По умолчанию
        </button>
        <button type="button" className="secondary" onClick={close}>
          Отмена
        </button>
        <button type="button" className="primary" disabled={!!warning} onClick={apply}>
          Сохранить
        </button>
      </footer>
    </Dialog>
  );
}
