const decimal = new Intl.NumberFormat("ru-RU", {minimumFractionDigits: 1, maximumFractionDigits: 1});

export function fileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "Размер неизвестен";
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 ** 2) return `${decimal.format(bytes / 1024)} КБ`;
  if (bytes < 1024 ** 3) return `${decimal.format(bytes / 1024 ** 2)} МБ`;
  return `${decimal.format(bytes / 1024 ** 3)} ГБ`;
}
