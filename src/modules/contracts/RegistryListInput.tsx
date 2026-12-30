import { useState } from "react";

/** Keep separators and spaces under the caret while the card tracks the normalized list. */
export function RegistryListInput({ label, values, onChange }: {
  label: string;
  values: string[];
  onChange: (items: string[]) => void;
}) {
  const [draft, setDraft] = useState<string>();
  return (
    <label className="wide">
      {label}, через запятую
      <input
        value={draft ?? values.join(", ")}
        onChange={event => {
          const text = event.target.value;
          setDraft(text);
          onChange(text.split(",").map(value => value.trim()).filter(Boolean));
        }}
        onBlur={() => setDraft(undefined)}
      />
    </label>
  );
}
