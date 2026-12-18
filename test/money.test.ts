import { describe, expect, it } from 'vitest';

import { majorToMinor, minorToMajor, toMinor } from '../src/money.ts';

describe('money', () => {
  it('converts major units to minor units exactly', () => {
    expect(majorToMinor('1500')).toBe(150_000n);
    expect(majorToMinor('1500.5')).toBe(150_050n);
    expect(majorToMinor('0.07')).toBe(7n);
    expect(majorToMinor(1500.5)).toBe(150_050n);
    // 0.1 + 0.2 is 0.30000000000000004 as a float; each part still converts exactly.
    expect(majorToMinor(0.1) + majorToMinor(0.2)).toBe(30n);
    expect(majorToMinor(19.99)).toBe(1999n);
  });

  it('refuses amounts it cannot represent exactly', () => {
    expect(() => majorToMinor('1.005')).toThrow(RangeError);
    expect(() => majorToMinor(1.005)).toThrow(RangeError);
    expect(() => majorToMinor('-5')).toThrow(RangeError);
    expect(() => majorToMinor(-5)).toThrow(RangeError);
    expect(() => majorToMinor('1e3')).toThrow(RangeError);
    expect(() => majorToMinor(Number.NaN)).toThrow(RangeError);
    expect(() => majorToMinor('')).toThrow(RangeError);
  });

  it('converts minor units to a two-decimal string', () => {
    expect(minorToMajor(150_050n)).toBe('1500.50');
    expect(minorToMajor(7n)).toBe('0.07');
    expect(minorToMajor(0n)).toBe('0.00');
    expect(() => minorToMajor(-1n)).toThrow(RangeError);
  });

  it('round-trips every kobo value in a naira', () => {
    for (let kobo = 0n; kobo < 100n; kobo += 1n) {
      expect(majorToMinor(minorToMajor(kobo))).toBe(kobo);
      expect(majorToMinor(Number(minorToMajor(kobo)))).toBe(kobo);
    }
  });

  it('accepts only whole, non-negative provider amounts', () => {
    expect(toMinor(150_000)).toBe(150_000n);
    expect(toMinor('150000')).toBe(150_000n);
    expect(() => toMinor(1500.5)).toThrow(RangeError);
    expect(() => toMinor(-1)).toThrow(RangeError);
    expect(() => toMinor('15e4')).toThrow(RangeError);
    expect(() => toMinor(null)).toThrow(RangeError);
  });
});
