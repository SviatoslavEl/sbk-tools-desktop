import { useId } from "react";

const symbols = {
  document:
    "M3 8V5a2 2 0 0 1 2-2h3m8 0h3a2 2 0 0 1 2 2v3M3 16v3a2 2 0 0 0 2 2h3m8 0h3a2 2 0 0 0 2-2v-3M2 12h20M8 8h8M8 16h6",
  merge: "M5 7H3v14h12v-2M8 16V3h9l4 4v9zM16 3v5h5M11 12h6",
  convert: "M3 8h17l-5-5m6 13H4l5 5",
};

export function ScannerSymbol({ mode }: { mode: keyof typeof symbols }) {
  return (
    <svg
      width={17}
      height={17}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.8"
      aria-hidden="true"
      focusable="false"
    >
      <path d={symbols[mode]} />
    </svg>
  );
}

/** Decoration for the empty drop target only. The document canvas has its own sizing and transforms. */
export function ScannerArtwork({ merge = false }: { merge?: boolean }) {
  const id = useId();
  return (
    <svg className="scanner-artwork" viewBox="0 0 238 150" fill="none" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={id + "page"} x2="0.5" y2="1">
          <stop stopColor="#fff" />
          <stop offset="1" stopColor="#eef2ff" />
        </linearGradient>
        <linearGradient id={id + "scan"} x2="0" y2="1">
          <stop stopColor="#11ccb0" stopOpacity="0" />
          <stop offset="1" stopColor="#11ccb0" stopOpacity=".33" />
        </linearGradient>
        <linearGradient id={id + "cover"} x2=".7" y2="1">
          <stop stopColor="#8581ff" />
          <stop offset="1" stopColor="#5045ce" />
        </linearGradient>
      </defs>
      <g transform="rotate(-16 119 103)">
        <rect x="57" y="24" width="82" height="100" rx="8" fill={"url(#" + id + "cover)"} />
        <path d="M66 41h33M66 51h39M66 61h27" stroke="#cbcaff" strokeWidth="3" strokeLinecap="round" />
      </g>
      <g transform="rotate(15 119 103)">
        <rect x="96" y="20" width="86" height="104" rx="9" fill="#b9d8ff" stroke="#9abeee" />
        <circle cx="164" cy="45" r="7" fill="#fff" />
        <path d="M125 86l28-28 29 28v21h-57z" fill="#749aef" />
      </g>
      <path
        d="M86 10h57l19 19v94a8 8 0 0 1-8 8H86a8 8 0 0 1-8-8V18a8 8 0 0 1 8-8z"
        fill={"url(#" + id + "page)"}
        stroke="#b3bfef"
        strokeWidth="1.5"
      />
      <path d="M143 10v13a6 6 0 0 0 6 6h13" fill="#c6d1ff" />
      <g strokeLinecap="round">
        <path d="M94 36h27" stroke="#6158df" strokeWidth="6" />
        <path d="M94 53h52M94 63h36M94 73h46M94 98h52M94 108h28" stroke="#c1cced" strokeWidth="4" />
      </g>
      {merge ? (
        <g>
          <circle cx="158" cy="112" r="22" fill="#098d80" stroke="white" strokeWidth="3" />
          <path
            d="M149 120v-3c0-6 9-5 9-11m9 14v-3c0-6-9-5-9-11v-3m-6 5 6-6 6 6"
            stroke="white"
            strokeWidth="3"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        </g>
      ) : (
        <g>
          <path d="M78 40h84v45H78z" fill={"url(#" + id + "scan)"} />
          <path d="M57 85h125" stroke="#19d7af" strokeWidth="6" strokeOpacity=".24" strokeLinecap="round" />
          <path d="M57 85h125" stroke="#00ae92" strokeWidth="2.5" strokeLinecap="round" />
        </g>
      )}
    </svg>
  );
}
