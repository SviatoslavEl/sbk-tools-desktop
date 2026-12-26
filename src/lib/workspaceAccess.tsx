import {
  createContext,
  type ReactNode,
  useContext,
  useLayoutEffect,
  useRef,
} from "react";
import { useNetworkAccess } from "./networkDiagnostics";

interface WorkspaceAccessValue {
  editor: boolean;
  message: string;
}
const WorkspaceAccessContext = createContext<WorkspaceAccessValue>({
  editor: true,
  message: "",
});

export interface WorkspaceBoundaryPolicy {
  allowMutations: boolean;
  disableFormControls: boolean;
}
const WorkspaceBoundaryPolicyContext = createContext<WorkspaceBoundaryPolicy>({
  allowMutations: false,
  disableFormControls: false,
});

/** Portals keep the same explicit policy as their source workspace boundary. */
export function useWorkspaceBoundaryPolicy(): WorkspaceBoundaryPolicy {
  return useContext(WorkspaceBoundaryPolicyContext);
}

export function WorkspaceAccessProvider({
  editor,
  message,
  children,
}: WorkspaceAccessValue & { children: ReactNode }) {
  return (
    <WorkspaceAccessContext.Provider value={{ editor, message }}>
      {children}
    </WorkspaceAccessContext.Provider>
  );
}

export function useWorkspaceAccess(): WorkspaceAccessValue {
  return useContext(WorkspaceAccessContext);
}

export function workspaceControlIsBlocked(
  editor: boolean,
  allowMutations: boolean,
  explicitMutation: boolean,
  disableFormControls: boolean,
  viewerAllowed: boolean,
): boolean {
  return (
    !editor &&
    !allowMutations &&
    !viewerAllowed &&
    (explicitMutation || disableFormControls)
  );
}

type WorkspaceControl = Pick<
  HTMLInputElement,
  "disabled" | "dataset" | "getAttribute" | "setAttribute" | "removeAttribute"
>;

// Overlay the network pause without taking ownership of React's disabled
// prop. That prop can change during the pause, or stay false on both sides
// of it, in which case React will not write it again on reconnect.
export function applyNetworkPause(control: WorkspaceControl, paused: boolean): void {
  if (paused && control.getAttribute("inert") === null) {
    control.dataset.networkInert = "true";
    control.setAttribute("inert", "");
  } else if (!paused && control.dataset.networkInert === "true") {
    control.removeAttribute("inert");
    delete control.dataset.networkInert;
  }
}

export function applyWorkspaceControlAccess(
  control: WorkspaceControl,
  blocked: boolean,
  message: string,
  disabledOwner: "boundary" | "component" = "boundary",
): void {
  if (blocked) {
    if (control.dataset.workspaceDisabled !== "true") {
      const originalTitle = control.getAttribute("title");
      control.dataset.workspaceWasDisabled = String(control.disabled);
      control.dataset.workspaceHadTitle = String(originalTitle !== null);
      if (originalTitle !== null) control.dataset.workspaceOriginalTitle = originalTitle;
      control.dataset.workspaceDisabled = "true";
    }
    // Controls opting into component ownership include workspace access in
    // their own React disabled prop. Do not overwrite that prop's live value
    // or restore an obsolete viewer/validation snapshot when access changes.
    if (disabledOwner === "boundary") control.disabled = true;
    control.setAttribute("aria-disabled", "true");
    // The current editor can change while the control stays blocked.
    control.setAttribute("title", message || "Общая база открыта только для просмотра");
  } else if (control.dataset.workspaceDisabled === "true") {
    if (disabledOwner === "boundary") {
      control.disabled = control.dataset.workspaceWasDisabled === "true";
    }
    control.removeAttribute("aria-disabled");
    if (control.dataset.workspaceHadTitle === "true") {
      control.setAttribute("title", control.dataset.workspaceOriginalTitle || "");
    } else {
      control.removeAttribute("title");
    }
    delete control.dataset.workspaceDisabled;
    delete control.dataset.workspaceWasDisabled;
    delete control.dataset.workspaceHadTitle;
    delete control.dataset.workspaceOriginalTitle;
  }
}

export function ReadOnlyWorkspaceBoundary({
  children,
  allowMutations = false,
  disableFormControls = false,
}: {
  children: ReactNode;
  allowMutations?: boolean;
  disableFormControls?: boolean;
}) {
  const access = useWorkspaceAccess();
  const network = useNetworkAccess();
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const container = root.current;
    if (!container) return;
    const update = () =>
      container
        .querySelectorAll<
          | HTMLInputElement
          | HTMLSelectElement
          | HTMLTextAreaElement
          | HTMLButtonElement
        >("button, input, select, textarea")
        .forEach((control) => {
          const explicitMutation = Boolean(
            control.closest("[data-workspace-mutation]"),
          );
          const viewerAllowed = Boolean(
            control.closest("[data-workspace-viewer-allowed]"),
          );
          const formControl =
            control instanceof HTMLInputElement ||
            control instanceof HTMLSelectElement ||
            control instanceof HTMLTextAreaElement;
          const paused = network.phase !== "connected";
          // Keep mounted form values, but disable operations and source-file exports.
          // Closing a dialog is local; diagnostics has its own explicit exemption.
          const closeControl = control instanceof HTMLButtonElement && (
            /^(Закрыть|Отмена|Отменить)$/.test(control.textContent?.trim() || "") ||
            /^Закрыть(?:\s|$)/.test(control.getAttribute("aria-label") || "")
          );
          const localControl = Boolean(control.closest("[data-network-offline-allowed]")) || closeControl;
          applyNetworkPause(control, paused && !localControl);
          const blocked = workspaceControlIsBlocked(
            access.editor,
            allowMutations,
            explicitMutation,
            disableFormControls && formControl,
            viewerAllowed,
          );
          const disabledOwner = control.closest('[data-workspace-managed-disabled="true"]')
            ? "component"
            : "boundary";
          applyWorkspaceControlAccess(control, blocked, access.message, disabledOwner);
        });
    update();
    const observer = new MutationObserver(update);
    observer.observe(container, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [
    access.editor,
    access.message,
    allowMutations,
    disableFormControls,
    children,
    network.phase,
  ]);
  return (
    <WorkspaceBoundaryPolicyContext.Provider value={{ allowMutations, disableFormControls }}>
      <div
        ref={root}
        data-workspace-access={
          access.editor || allowMutations ? "editor" : "viewer"
        }
      >
        {children}
      </div>
    </WorkspaceBoundaryPolicyContext.Provider>
  );
}
