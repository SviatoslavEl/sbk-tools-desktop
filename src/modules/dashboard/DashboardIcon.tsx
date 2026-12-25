const glyphs = {
  turnover: (
    <>
      <path d="M4 5v14h16" />
      <path d="m8 13 4-4 3 3 5-7m-5 0h5v5" />
    </>
  ),
  overdue: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  upcoming: (
    <>
      <rect x="3" y="5" width="18" height="16" rx="3" />
      <path d="M3 10h18M8 3v4m8-4v4m-7 8 2 2 4-4" />
    </>
  ),
  queue: (
    <>
      <path d="m3 6 1.6 1.6 3.2-3.2M12 6h9M3 13l1.6 1.6 3.2-3.2M12 13h9M3 20l1.6 1.6 3.2-3.2M12 20h9" />
    </>
  ),
  owner: (
    <>
      <circle cx="12" cy="7" r="4" />
      <path d="M4 21a8 7 0 0 1 16 0" />
    </>
  ),
  actions: <path d="M13 2 4 14h7l-1 8 10-13h-8l1-7Z" />,
  warning: (
    <>
      <path d="m10.4 4-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.6-3l-8-14a1.8 1.8 0 0 0-3.2 0Z" />
      <path d="M12 9v4m0 4h.01" />
    </>
  ),
};
export function DashboardIcon({ name, size = 17 }: { name: keyof typeof glyphs; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.85"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {glyphs[name]}
    </svg>
  );
}
