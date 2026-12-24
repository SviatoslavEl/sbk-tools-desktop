import type { SnapshotLink } from "./types";

const serviceField = (key: string) =>
  [
    "updatedAt",
    "lastModifiedAt",
    "lastViewedAt",
    "indexedAt",
    "syncedAt",
  ].includes(key);
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .filter(([key, v]) => v !== undefined && !serviceField(key))
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => `${JSON.stringify(key)}:${stable(child)}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "undefined";
}

export function snapshotDifferences(
  snapshot: SnapshotLink["snapshot"],
  current: unknown,
) {
  if (!current || typeof current !== "object" || Array.isArray(current))
    return null;
  const payload = current as Record<string, unknown>;
  return [...new Set([...Object.keys(snapshot), ...Object.keys(payload)])]
    .filter(
      (key) =>
        !serviceField(key) && stable(snapshot[key]) !== stable(payload[key]),
    )
    .map((key) => ({ key, snapshot: snapshot[key], current: payload[key] }));
}

export function snapshotValue(value: unknown) {
  if (value == null || value === "") return "Не указано";
  if (typeof value === "boolean") return value ? "Да" : "Нет";
  return typeof value === "object"
    ? JSON.stringify(value, null, 2)
    : String(value);
}

export const snapshotFieldLabels: Record<string, string> = {
  number: "Номер",
  fullName: "ФИО",
  name: "Название",
  customer: "Заказчик",
  subject: "Предмет",
  role: "Роль",
  grade: "Грейд",
  skills: "Навыки",
  basis: "Основание сотрудничества",
  qualification: "Квалификация",
  documents: "Документы",
  startDate: "Дата начала",
  endDate: "Дата окончания",
  availableFrom: "Доступен с",
  availableTo: "Доступен до",
  disclosureAllowed: "Разрешение на раскрытие",
  paymentStatus: "Оплата",
  stage: "Стадия договора",
  amount: "Сумма",
  cost: "Себестоимость",
  notes: "Примечания",
  attachments: "Вложения",
  contact: "Контакт",
  price: "Цена",
  margin: "Маржа",
};

/** Describe changes without printing files, paths, secrets or the whole personnel file. */
export function describeDifferences(
  diff: NonNullable<ReturnType<typeof snapshotDifferences>>,
) {
  const labels: Record<string, string> = {
    ...snapshotFieldLabels,
    expiresDate: "Срок действия",
    issuedDate: "Выдан",
    checkedAt: "Проверка",
    disclosureBlocked: "Запрет передачи",
    validUntil: "Действует по",
    customerSignedAt: "Подпись заказчика",
    currency: "Валюта",
    taxBase: "Основа НДС",
    adjustedAmount: "Изменённая цена",
    paidAmount: "Оплачено",
  };
  const visible = new Set([
    "expiresDate",
    "issuedDate",
    "checkedAt",
    "validUntil",
    "disclosureBlocked",
    "disclosureAllowed",
    "startDate",
    "endDate",
    "customerSignedAt",
    "currency",
    "taxBase",
    "stage",
    "availableFrom",
    "availableTo",
  ]);
  function show(k: string, a: unknown, b: unknown): string[] {
    if (stable(a) === stable(b)) return [];
    const key = labels[k] || "Реквизиты";
    if (
      Array.isArray(a) &&
      Array.isArray(b) &&
      [...a, ...b].every((x) => x && typeof x.id === "string")
    ) {
      const prior = new Map(a.map((x) => [x.id, x]));
      const next = new Map(b.map((x) => [x.id, x]));
      return Array.from(new Set([...prior.keys(), ...next.keys()])).flatMap(
        (id, i) => {
          const before = prior.get(id),
            after = next.get(id);
          const name = key + " №" + (i + 1);
          if (!before || !after)
            return [name + (after ? " добавлен" : " удалён")];
          return (snapshotDifferences(before, after) || []).flatMap((d) =>
            show(d.key, d.snapshot, d.current).map((t) => name + " · " + t),
          );
        },
      );
    }
    const display = (x: unknown) =>
      x == null || ["boolean", "number", "string"].includes(typeof x);
    return [
      visible.has(k) && display(a) && display(b)
        ? key + " · " + snapshotValue(a) + " → " + snapshotValue(b)
        : key + " · изменено",
    ];
  }
  return (
    [...new Set(diff.flatMap((d) => show(d.key, d.snapshot, d.current)))].join(
      ". ",
    ) || "Изменён состав или порядок данных"
  );
}
