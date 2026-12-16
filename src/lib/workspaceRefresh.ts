/** Timers may run more frequently than the shared folder can answer.
 * A tick can reuse an active read. Explicit invalidations must supersede it. */
export function scheduledWorkspaceRefresh() {
  return new CustomEvent("sbk-workspace-refresh", { detail: { scheduled: true } });
}

export function isScheduledWorkspaceRefresh(event?: Event): boolean {
  return (event as CustomEvent<{ scheduled?: boolean }> | undefined)?.detail?.scheduled === true;
}

/** Mount one independent read and keep only its latest applicable response. */
export function watchWorkspaceRead<T>(
  read: (current: () => boolean) => Promise<T>,
  receive: (value: T) => void,
  failure: (error: unknown) => void,
  invalidate?: () => void,
) {
  let generation = 0;
  let pending = false;
  const refresh = (event?: Event) => {
    const scheduled = isScheduledWorkspaceRefresh(event);
    if (pending && scheduled) return;
    const request = ++generation;
    const current = () => generation === request;
    pending = true;
    if (!scheduled) invalidate?.();
    void read(current)
      .then(value => { if (current()) receive(value); })
      .catch(error => { if (current()) failure(error); })
      .finally(() => { if (current()) pending = false; });
  };
  refresh();
  window.addEventListener("sbk-workspace-refresh", refresh);
  return () => {
    generation++;
    window.removeEventListener("sbk-workspace-refresh", refresh);
  };
}
