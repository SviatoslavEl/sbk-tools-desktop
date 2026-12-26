import { useEffect, useRef, useState } from "react";
import { ToolIcon } from "./ToolIcon";

type Props = {
  path: string;
  mode: string;
  status: "is-editor" | "is-viewer" | "is-unknown";
  onOpen: () => void;
};

export function WorkspaceLocation({ path, mode, status, onOpen }: Props) {
  const name = path.split(/[\\/]/).filter(Boolean).slice(-2).join(" / ") || path;
  const tip = useRef<HTMLDivElement>(null);
  const [visible, show] = useState(false);

  useEffect(() => {
    if (!visible) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === "Escape") show(false);
    };
    window.addEventListener("keydown", dismiss);
    return () => window.removeEventListener("keydown", dismiss);
  }, [visible]);

  return (
    <div className="sidebar-location" onMouseEnter={() => show(true)}
      onMouseLeave={(e) => { if (!e.currentTarget.querySelector(":focus-visible")) show(false); }}>
      <button className="sidebar-workspace" type="button" aria-label="Открыть настройки рабочей папки"
        aria-describedby="sidebar-workspace-path" onFocus={() => show(true)} onBlur={() => show(false)}
        onKeyDown={(e) => {
          const box = tip.current;
          if (!visible || !box || box.scrollHeight <= box.clientHeight) return;
          if (e.key !== "PageDown" && e.key !== "PageUp") return;
          e.preventDefault();
          box.scrollTop += (e.key === "PageDown" ? 1 : -1) * Math.max(20, box.clientHeight - 24);
        }}
        onClick={() => { show(false); onOpen(); }}>
        <span className={`workspace-dot ${status}`} aria-hidden="true" />
        <span className="nav-label"><strong>{name}</strong><small>{mode}</small></span>
        <ToolIcon name="folder" />
      </button>
      <div id="sidebar-workspace-path" className="sidebar-workspace-path" ref={tip} role="tooltip"
        tabIndex={-1} hidden={!visible}>
        <strong>Рабочая папка · {mode}</strong>
        <div>{path}</div>
      </div>
    </div>
  );
}
