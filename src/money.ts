/**
 * Money is an integer count of minor units (kobo for NGN), held as a bigint.
 * Floating point never touches an amount: 0.1 + 0.2 is not 0.3, and a ledger
 * that is off by one kobo is wrong.
 */

const MAJOR = /^(\d+)(?:\.(\d{1,2}))?$/;

/** "1500.5" or 1500.5 (major units) -> 150050n. Rejects more than two decimals. */
export function majorToMinor(value: string | number): bigint {
  const text = typeof value === 'number' ? numberToPlain(value) : value.trim();
  const match = MAJOR.exec(text);
  if (!match) {
    throw new RangeError(`not a money amount with at most two decimals: ${String(value)}`);
  }
  const whole = match[1] ?? '0';
  const fraction = (match[2] ?? '').padEnd(2, '0');
  return BigInt(whole) * 100n + BigInt(fraction);
}

/** 150050n -> "1500.50", for providers that take major units. */
export function minorToMajor(minor: bigint): string {
  if (minor < 0n) throw new RangeError('amount must not be negative');
  const whole = minor / 100n;
  const fraction = (minor % 100n).toString().padStart(2, '0');
  return `${whole}.${fraction}`;
}

/** A provider's integer minor-unit field (number or digit string) -> bigint. */
export function toMinor(value: unknown): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^\d+$/.test(value)) return BigInt(value);
  throw new RangeError(`not an integer amount in minor units: ${String(value)}`);
}

/** For JSON responses. Amounts above 2^53 - 1 kobo are refused at the door. */
export function minorToJson(minor: bigint): number {
  const n = Number(minor);
  if (!Number.isSafeInteger(n)) throw new RangeError('amount too large to serialise');
  return n;
}

/**
 * A JSON number from a provider, written out without exponent notation.
 * Only values that survive a round trip through two decimals are accepted.
 */
function numberToPlain(value: number): string {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`not a money amount: ${value}`);
  }
  const fixed = value.toFixed(2);
  if (Number(fixed) !== value) {
    throw new RangeError(`amount has more than two decimals: ${value}`);
  }
  return fixed;
}
