import "./registry-studio.css";

// Decorative only. The corresponding metric or action always has a text label.
const paths = {
  files: "M5 5v15a1 1 0 0 0 1 1h11M9 3h7l4 4v10H9zM16 3v5h4M12 11h5m-5 3h3",
  people: "M14 20v-1a5 5 0 0 0-5-5H7a5 5 0 0 0-5 5v1M12 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0M16 3.5a4 4 0 0 1 0 7.5M17 14a5 5 0 0 1 5 5v1",
  cycle: "M21 11a9 9 0 1 1-4-7M21 3l-9 10-3-3",
  wallet: "M4 6l12-3v3M5 6h15v14H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2M20 11h-5a2 2 0 0 0 0 4h5",
  clock: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 7v5l3 2",
  calendar: "M4 5h16v16H4zM8 3v4m8-4v4M4 10h16M8 15l3 3 5-5",
  bids: "M3 9a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10H3zM8 7V4h8v3M3 12h18M10 12v2h4v-2",
  sent: "M3 10 21 3l-7 18-3-8-8-3ZM11 13 21 3",
  won: "M7 3h10v6a5 5 0 1 1-10 0zM7 5H3a6 6 0 0 0 5 6M17 5h4a6 6 0 0 1-5 6M12 14v6m-4 1h8",
  company: "M3 21h18M5 21V4h10v17M15 10h4v11M8 8h1m2 0h1m-4 4h1m2 0h1m-4 4h1m2 0h1",
  columns: "M3 4h18v16H3zM9 4v16m6-16v16",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0M15 15l6 6",
  plus: "M5 12h14M12 5v14",
  download: "M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5",
  archive: "M3 4h18v5H3zM5 9v11h14V9M10 13h4",
};
export function RegistryIcon({ name }: { name: keyof typeof paths }) {
  return <svg className="registry-icon" aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <path d={paths[name]} />
  </svg>;
}
