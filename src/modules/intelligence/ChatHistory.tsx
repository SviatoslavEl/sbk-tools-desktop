import { useState } from "react";
import { Dialog } from "../../components/Dialog";
import { ToolIcon } from "../../components/ToolIcon";
import { filterChats, threadName, type ChatLibrary, type ChatListView, type ChatThread, type ChatProject } from "./chatModel";

interface ChatHistoryProps {
  library: ChatLibrary;
  view: ChatListView;
  selectedId: string;
  open: boolean;
  disabled: boolean;
  search: string;
  onSearch: (value: string) => void;
  onView: (view: ChatListView) => void;
  onNewChat: () => void;
  onNewProject: () => void;
  onProject: (project: ChatProject) => void;
  onThread: (thread: ChatThread) => void;
  onActions: (thread: ChatThread) => void;
}

export function ChatHistory({
  library, view, selectedId, open, disabled, search, onSearch, onView, onNewChat, onNewProject, onProject, onThread, onActions,
}: ChatHistoryProps) {
  const visible = filterChats(library, view, search);
  return <aside className={`iw-chat-history${open ? " is-open" : ""}`} aria-label="История чатов">
    <button type="button" className="secondary iw-chat-new" disabled={disabled} onClick={onNewChat}><ToolIcon name="plus" width={15} height={15} />Новый чат</button>
    <nav className="iw-chat-folders" aria-label="Папки и архив">
      <button type="button" disabled={disabled} aria-current={view === "recent" ? "page" : undefined} onClick={() => onView("recent")}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
          <path d="M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-5 3V6a2 2 0 0 1 1-2ZM8 9h9m-9 4h5" strokeLinejoin="round" />
        </svg>Чаты
      </button>
      {library.projects.map((project) => <div key={project.id} className="iw-chat-history-row">
        <button type="button" title={project.name} disabled={disabled}
          aria-current={typeof view === "object" && view.projectId === project.id ? "page" : undefined}
          onClick={() => onView({ projectId: project.id })}><ToolIcon name="folder" /><span>{project.name}</span></button>
        <button type="button" disabled={disabled} aria-label={"Настройки проекта " + project.name} onClick={() => onProject(project)}>⋯</button>
      </div>)}
      <button type="button" disabled={disabled} onClick={onNewProject}><ToolIcon name="plus" width={15} height={15} />Новый проект</button>
      <button type="button" disabled={disabled} aria-current={view === "archive" ? "page" : undefined} onClick={() => onView("archive")}><ToolIcon name="archive" /> Архив чатов</button>
    </nav>
    <input className="iw-chat-search" type="search" aria-label="Найти чат в открытой папке" placeholder="Поиск в папке" value={search} onChange={(event) => onSearch(event.target.value)} />
    {visible.length > 0 ? <ul>
      {visible.map((thread) => <li className="iw-chat-history-row" key={thread.id}>
        <button type="button" aria-current={selectedId === thread.id ? "true" : undefined} disabled={disabled}
          onClick={() => onThread(thread)} title={threadName(thread)}>
          {thread.draft && <span className="iw-chat-draft-label">Черновик · </span>}{threadName(thread)}
        </button>
        <button type="button" className="iw-chat-row-actions" title="Действия с чатом" aria-label={"Действия: " + threadName(thread)}
          disabled={disabled} onClick={() => onActions(thread)}>⋯</button>
      </li>)}
    </ul> : <p className="iw-chat-history-note">{search ? "Совпадений нет" : view === "archive" ? "Архив пуст" : "Пока нет чатов"}</p>}
  </aside>;
}

export function ChatActionsDialog({ thread, library, saving, error, onClose, onMove, onArchive, onDelete, onRename, locked }: {
  thread: ChatThread;
  library: ChatLibrary;
  saving: boolean;
  error: string;
  locked: boolean;
  onClose: () => void;
  onMove: (projectId?: string) => void;
  onArchive: () => void;
  onDelete: () => void;
  onRename: (title: string) => void;
}) {
  const [title, setTitle] = useState(threadName(thread));
  return <Dialog title="Действия с чатом" width="480px" closeDisabled={saving} onClose={onClose}>
    <div className="dialog-body iw-chat-organize">
      {error && <p role="alert">{error}</p>}
      <form className="iw-chat-edit-title" onSubmit={(event) => { event.preventDefault(); if (title.trim()) onRename(title.trim()); }}>
        <label>Название чата<input value={title} maxLength={100} onChange={(event) => setTitle(event.target.value)} /></label>
        <button type="submit" className="secondary" disabled={saving || !title.trim() || title.trim() === threadName(thread)}>Переименовать</button>
      </form>
      <label>Переместить в проект<select value={thread.projectId || ""} disabled={saving} onChange={(event) => onMove(event.target.value || undefined)}>
        <option value="">Без проекта</option>
        {library.projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
      </select></label>
      {locked && <p className="help-text">Чтобы удалить или архивировать чат, остановите разбор или дождитесь результата.</p>}
      <button type="button" className="secondary" disabled={saving || locked} onClick={onArchive}>{thread.archived ? "Вернуть из архива" : "Архивировать чат"}</button>
      <button type="button" className="text-danger" disabled={saving || locked} onClick={onDelete}>Удалить чат…</button>
    </div>
  </Dialog>;
}
