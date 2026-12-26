import type { SVGProps } from "react";

export type ToolIconName = "plus" | "help" | "close" | "connection" | "payments" | "dashboard" | "procurement" | "calculator" | "scanner" | "contracts" | "counterparties" | "staff" | "archive" | "settings" | "about" | "chevron-left" | "chevron-right" | "folder" | "lock" | "check" | "arrow-right" | "proposals" | "devices" | "status" | "search" | "intelligence";

const paths: Record<ToolIconName, React.ReactNode> = {
  plus: <path d="M5 12h14M12 5v14" />,
  close: <path d="m6 6 12 12M6 18 18 6" />,
  help: <><circle cx="12" cy="12" r="9.5" /><path d="M9 9a3 3 0 1 1 4.2 2.7c-.9.4-1.2.9-1.2 2M12 17v.1" /></>,
  connection: <><path d="M2.5 8a15 15 0 0 1 19 0M6 11.6a9.5 9.5 0 0 1 12 0m-8.8 3.5a4.5 4.5 0 0 1 5.6 0" /><circle cx="12" cy="18.5" r=".8" fill="currentColor" /></>,
  intelligence: <><path fill="currentColor" fillOpacity=".18" d="m12 3 2.3 6.7L21 12l-6.7 2.3L12 21l-2.3-6.7L3 12l6.7-2.3z" /><path d="M19 3v4m-2-2h4" /></>,
  proposals: <><path d="M11 21H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v3M8 8h6m-6 4h3" /><path fill="currentColor" fillOpacity=".18" d="m13 17 6.5-6.5a1 1 0 0 1 1.4 0l1 1a1 1 0 0 1 0 1.4L15.5 19.5 12 20.5Z" /></>,
  devices: <><rect x="2" y="3" width="17" height="13" rx="2" /><path d="M7 20h5m-2-4v4" /><rect x="15" y="10" width="7" height="11" rx="1.5" fill="var(--surface)" /><path d="M18 18.5h1" /></>,
  status: <><rect x="2.5" y="3" width="19" height="18" rx="4" /><path d="M3 12h4l3-6 4 12 3-6h4" /></>,
  search: <><circle cx="10" cy="10" r="6" /><path d="m15 15 6 6" /></>,
  payments: <><rect x="2" y="5" width="20" height="14" rx="3"/><path d="M2 10h20M6 15h4m5 0 1.5 1.5L19 13"/></>,
  dashboard: <><rect x="3" y="3" width="7" height="10" rx="1.6" fill="currentColor" fillOpacity=".2" /><rect x="14" y="3" width="7" height="6" rx="1.6" /><rect x="3" y="17" width="7" height="4" rx="1.6" /><rect x="14" y="13" width="7" height="8" rx="1.6" fill="currentColor" fillOpacity=".2" /></>,
  procurement: <><rect x="4" y="6" width="16" height="15" rx="2" /><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M8 11h8M8 15h5" /></>,
  calculator: <><rect x="4" y="2.5" width="16" height="19" rx="3" /><path d="M8 7h8M8 11h.2M12 11h.2M16 11h.2M8 14.5h.2M12 14.5h.2M16 14.5V18M8 18h.2M12 18h.2" /></>,
  scanner: <><path d="M4 7V4h4m8 0h4v3M4 17v3h4m8 0h4v-3M3 12h18" /><path d="M8 9V7h8v2M8 15v2h8v-2" /></>,
  contracts: <path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h6M14 3v6h6l-6-6M20 9v3M8 12h5m-5 4h3m3 2 2.5 2.5L22 15" />,
  counterparties: <><path d="M3 21h18M5 21V5l8-2v18m0-13h6v13M8 7h2m-2 4h2m-2 4h2m6-3h1m-1 4h1" /></>,
  staff: <><circle cx="9" cy="8" r="3" /><path d="M3 21v-3a6 6 0 0 1 12 0v3m1-16a3 3 0 0 1 0 6m2 4a5 5 0 0 1 3 5v1" /></>,
  archive: <><rect x="3" y="3" width="18" height="5" rx="1" /><path d="M5 8v12h14V8m-10 4h6" /></>,
  settings: <>
    <path d="M10.5 2h3l.55 2.45a8 8 0 0 1 1.83.76l2.12-1.34 2.13 2.13-1.34 2.12a8 8 0 0 1 .76 1.83L22 10.5v3l-2.45.55a8 8 0 0 1-.76 1.83L20.13 18 18 20.13l-2.12-1.34a8 8 0 0 1-1.83.76L13.5 22h-3l-.55-2.45a8 8 0 0 1-1.83-.76L6 20.13 3.87 18l1.34-2.12a8 8 0 0 1-.76-1.83L2 13.5v-3l2.45-.55a8 8 0 0 1 .76-1.83L3.87 6 6 3.87l2.12 1.34a8 8 0 0 1 1.83-.76Z" />
    <circle cx="12" cy="12" r="3.35" />
  </>,
  about: <><circle cx="12" cy="12" r="9" /><path d="M12 11v6m0-10v.1" /></>,
  "chevron-left": <path d="m14 6-6 6 6 6" />,
  "chevron-right": <path d="m10 6 6 6-6 6" />,
  folder: <path d="M3 7V5a1 1 0 0 1 1-1h5l2 3h9a1 1 0 0 1 1 1v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM3 10h18" />,
  lock: <><rect x="5" y="10" width="14" height="11" rx="2" /><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 4v3" /></>,
  check: <path d="m5 12 4 4L19 6" />,
  "arrow-right": <path d="M4 12h16m-6-6 6 6-6 6" />,
};

/** Local vector icons stay crisp on Windows and macOS without a font dependency. */
export function ToolIcon({ name, ...props }: SVGProps<SVGSVGElement> & { name: ToolIconName }) {
  return <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false" {...props}>{paths[name]}</svg>;
}
