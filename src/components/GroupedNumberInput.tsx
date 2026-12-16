import { useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef, type KeyboardEvent } from "react";

const spaces = /[ \u00a0\u2007\u2009\u202f]/gu;
const decimal = /^-?\d*(?:\.\d*)?$/u;
const completeDecimal = /^-?(?:\d+(?:\.\d*)?|\.\d+)$/u;
const separator = "\u202f";

export function canonicalNumberText(text: string) {
  return text.replace(spaces, "").replace(/−/gu, "-").replace(/,/gu, ".");
}

function inputText(value: string | number): string {
  if (typeof value === "string") return canonicalNumberText(value);
  if (!Number.isFinite(value)) return "";
  const text = String(value);
  if (!text.includes("e")) return text;
  const [mantissa, exponent] = String(Math.abs(value)).split("e");
  const [whole, fraction = ""] = mantissa.split(".");
  const digits = whole + fraction;
  const split = whole.length + Number(exponent);
  const sign = value < 0 ? "-" : "";
  if (split <= 0) return `${sign}0.${"0".repeat(-split)}${digits}`;
  if (split >= digits.length) return sign + digits.padEnd(split, "0");
  return `${sign}${digits.slice(0, split)}.${digits.slice(split)}`;
}

export function groupNumberText(value: string | number): string {
  const raw = inputText(value);
  if (!decimal.test(raw)) return typeof value === "string" ? value : raw;
  const [integer, fraction] = raw.split(".");
  const first = integer.startsWith("-") ? 1 : 0;
  const groups = [integer.slice(0, first + ((integer.length - first) % 3 || 3))];
  for (let index = groups[0].length; index < integer.length; index += 3) groups.push(integer.slice(index, index + 3));
  const grouped = groups.join(separator);
  return fraction === undefined ? grouped : `${grouped},${fraction}`;
}

export function groupedCaret(text: string, charactersBefore: number): number {
  if (charactersBefore <= 0) return 0;
  for (let index = 0; index < text.length; index++) {
    if (text[index] !== separator && --charactersBefore === 0) return index + 1;
  }
  return text.length;
}

type Props = Omit<ComponentPropsWithoutRef<"input">, "type" | "value" | "defaultValue" | "onChange" | "inputMode" | "min" | "max" | "step"> & {
  value: string | number;
  min?: string | number;
  max?: string | number;
  step?: string | number;
  onValueChange?: (value: string) => void;
};

export function numberRangeIssue(raw: string, min?: string | number, max?: string | number) {
  if (!raw) return "";
  const value = Number(raw);
  if (!completeDecimal.test(raw) || !Number.isFinite(value)) return "Введите число.";
  if (min != null && value < Number(min)) return `Минимум — ${groupNumberText(min)}.`;
  if (max != null && value > Number(max)) return `Максимум — ${groupNumberText(max)}.`;
  return "";
}

export function GroupedNumberInput({ value, onValueChange, min, max, step, onBlur, onKeyDown, readOnly, ...props }: Props) {
  const element = useRef<HTMLInputElement>(null);
  const nextCaret = useRef<number | null>(null);
  const [edit, setEdit] = useState<{ text: string; origin: string | number }>();
  const current = inputText(value);
  const draft = edit && (edit.origin === value || edit.text === current ||
    (completeDecimal.test(edit.text) && current === inputText(Number(edit.text)))) ? edit.text : undefined;
  const raw = draft ?? current;
  const display = groupNumberText(draft ?? value);
  const numeric = completeDecimal.test(raw) ? Number(raw) : undefined;
  const rangeIssue = numberRangeIssue(raw, min, max);

  useLayoutEffect(() => {
    const input = element.current;
    input?.setCustomValidity(rangeIssue);
    if (input && nextCaret.current != null && document.activeElement === input) {
      const caret = groupedCaret(input.value, nextCaret.current);
      input.setSelectionRange(caret, caret);
    }
    nextCaret.current = null;
  });

  function change(text: string, caret: number) {
    if (!decimal.test(text) || (completeDecimal.test(text) && !Number.isFinite(Number(text)))) return;
    nextCaret.current = caret;
    setEdit({ text, origin: value });
    onValueChange?.(completeDecimal.test(text) ? text : "");
  }

  function keyDown(event: KeyboardEvent<HTMLInputElement>) {
    onKeyDown?.(event);
    if (event.defaultPrevented || readOnly || !onValueChange || event.metaKey || event.ctrlKey || event.altKey) return;
    const { selectionStart, selectionEnd } = event.currentTarget;
    if (selectionStart === selectionEnd && selectionStart != null) {
      const backward = event.key === "Backspace" && display[selectionStart - 1] === separator;
      const forward = event.key === "Delete" && display[selectionStart] === separator;
      if (backward || forward) {
        event.preventDefault();
        const before = canonicalNumberText(display.slice(0, selectionStart)).length;
        const remove = backward ? before - 1 : before;
        change(raw.slice(0, remove) + raw.slice(remove + 1), backward ? before - 1 : before);
        return;
      }
    }
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    const increment = step == null || step === "any" ? 1 : Number(step);
    const precision = Math.max(0, Math.min(15, Math.max(raw.split(".")[1]?.length ?? 0, inputText(increment).split(".")[1]?.length ?? 0)));
    const next = Math.max(min == null ? -Infinity : Number(min), Math.min(max == null ? Infinity : Number(max),
      (numeric ?? 0) + (event.key === "ArrowUp" ? increment : -increment)));
    if (Number.isFinite(next)) {
      const text = inputText(Number(next.toFixed(precision)));
      change(text, text.length);
    }
  }

  return <input {...props} ref={element} type="text" inputMode="decimal" value={display} readOnly={readOnly}
    aria-invalid={props["aria-invalid"] || Boolean(rangeIssue) || undefined}
    title={props.title ?? (rangeIssue || undefined)}
    onKeyDown={keyDown}
    onBlur={(event) => { setEdit(undefined); onBlur?.(event); }}
    onChange={(event) => {
      const input = event.currentTarget;
      const before = canonicalNumberText(input.value.slice(0, input.selectionStart ?? input.value.length)).length;
      const text = canonicalNumberText(input.value);
      if (decimal.test(text) && !(completeDecimal.test(text) && !Number.isFinite(Number(text)))) change(text, before);
      else {
        input.value = display;
        const caret = groupedCaret(display, before);
        input.setSelectionRange(caret, caret);
      }
    }} />;
}
