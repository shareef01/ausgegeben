import { describe, expect, it } from 'vitest';
import { hasArithmeticOperator, parseAmountExpression } from '@/utils/amountExpression';

describe('amountExpression', () => {
  it('detects arithmetic operators while ignoring plain numbers', () => {
    expect(hasArithmeticOperator('12.50')).toBe(false);
    expect(hasArithmeticOperator('12,50')).toBe(false);
    expect(hasArithmeticOperator('12.50 + 4.20')).toBe(true);
    expect(hasArithmeticOperator('30 / 2')).toBe(true);
    expect(hasArithmeticOperator('3 * 4.50')).toBe(true);
    expect(hasArithmeticOperator('50 - 12.25')).toBe(true);
  });

  it('evaluates expressions in exact minor units without IEEE 754 drift', () => {
    expect(parseAmountExpression('0.1 + 0.2', 'en')).toBe(0.3);
    expect(parseAmountExpression('12.50 + 4.20', 'en')).toBe(16.7);
    expect(parseAmountExpression('19,99 + 0,01', 'de')).toBe(20);
    expect(parseAmountExpression('2 + 3 * 4', 'en')).toBe(14);
    expect(parseAmountExpression('100 - 25.50 - 4.50', 'en')).toBe(70);
    expect(parseAmountExpression('30 / 4', 'en')).toBe(7.5);
    expect(parseAmountExpression('10 / 3', 'en')).toBe(3.33);
    expect(parseAmountExpression('2 × 4,50', 'de')).toBe(9);
    expect(parseAmountExpression('15 ÷ 2', 'en')).toBe(7.5);
  });

  it.each([
    ['0.07 / 0.56', 0.13],
    ['0.15 * 4.10', 0.62],
    ['1000000000 - 999999999.99', null],
  ])('evaluates %s at the supported cent precision', (input, value) => {
    expect(parseAmountExpression(input, 'en')).toBe(value);
  });

  it('rejects malformed or divide-by-zero expressions safely', () => {
    expect(parseAmountExpression('', 'en')).toBeNull();
    expect(parseAmountExpression('10 / 0', 'en')).toBeNull();
    expect(parseAmountExpression('10 +', 'en')).toBeNull();
    expect(parseAmountExpression('alert(1)', 'en')).toBeNull();
  });
});
