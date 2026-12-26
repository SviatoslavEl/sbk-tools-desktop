/** Номер хранится в исходном виде, включая знак № из старых карточек. */
export function contractNumber(value: string) {
  return (value || "").trim().replace(/^(?:№\s*)+/u, "");
}

export function contractLabel(value: string) {
  const number = contractNumber(value);
  return number ? "Договор № " + number : "Договор без номера";
}
