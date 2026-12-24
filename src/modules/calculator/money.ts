/** Exact decimal inputs shared by the calculator, procurement and КП.
 * A quoted gross price owns its final kopeck. For a net price VAT is
 * rounded separately, once, after quantity and discount have been applied. */
export function halfUp(numerator: bigint, denominator: bigint): bigint {
  if (numerator < 0n) return -halfUp(-numerator, denominator);
  return (numerator * 2n + denominator) / (denominator * 2n);
}

export function decimalRatio(value: number): [bigint, bigint] {
  if (!Number.isFinite(value)) throw new Error("Укажите конечное число.");
  const [mantissa, exponent = "0"] = String(value).toLowerCase().split("e");
  const [whole, fraction = ""] = mantissa.split(".");
  const scale = fraction.length - Number(exponent);
  const raw = BigInt(whole + fraction);
  return scale < 0 ? [raw * 10n ** BigInt(-scale), 1n] : [raw, 10n ** BigInt(scale)];
}

export function moneyMinor(value: number): bigint {
  const [n,d] = decimalRatio(value);
  return halfUp(n * 100n,d);
}

export function rubles(minor: bigint) {
  const n = Number(minor);
  if (!Number.isSafeInteger(n)) throw new Error("Превышена допустимая точность суммы.");
  return n / 100;
}

export function splitVatMinor(base: bigint, basis: "gross"|"net", vatRate: number) {
  const [rate, divisor] = decimalRatio(vatRate);
  const vat = halfUp(base * rate, 100n * divisor + (basis === "gross" ? rate : 0n));
  return { net: basis === "net" ? base : base - vat, vat, gross: basis === "net" ? base + vat : base };
}

export function quotedMoney(value: number, basis: "gross"|"net", rate: number) {
  const {net, vat, gross} = splitVatMinor(moneyMinor(value), basis, rate);
  return { priceNet: rubles(net), outputVat: rubles(vat), priceGross: rubles(gross) };
}

/** Minimum whole kopecks of additional profit at unchanged net revenue. */
export function marginGapMinor(profit: bigint, base: bigint, threshold: number) {
  const [numerator, denominator] = decimalRatio(threshold);
  const divisor = 100n * denominator;
  const gap = base * numerator - profit * divisor;
  return gap > 0n ? (gap + divisor - 1n) / divisor : 0n;
}

export function belowPercent(profit: bigint, base: bigint, threshold: number) {
  if (base === 0n) return profit < 0n || threshold > 0;
  return marginGapMinor(profit, base, threshold) > 0n;
}

export function productMinor(...factors: number[]) {
  let numerator = 100n, denominator = 1n;
  for (const factor of factors) {
    const [n,d] = decimalRatio(factor);
    numerator *= n;
    denominator *= d;
  }
  return halfUp(numerator,denominator);
}
