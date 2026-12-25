import { parseAmount } from '@/utils/currency';
import { fromMinorUnits, toMinorUnits } from '@/utils/money';
import type { Locale } from '@/i18n';

const MAX_OPERAND = 1_000_000_000;
const MINOR_UNITS_PER_UNIT = 100n;

function parseOperand(input: string, locale?: Locale): number | null {
  const amount = parseAmount(input, locale);
  return amount !== null && amount < MAX_OPERAND ? toMinorUnits(amount) : null;
}

function roundedRatio(numerator: bigint, denominator: bigint): number {
  return Number((numerator + denominator / 2n) / denominator);
}

/**
 * Safely evaluates simple two-or-more-term arithmetic expressions in monetary
 * minor units (e.g. `12.50 + 4.20`, `45 - 5`, `12,50 * 2`, `30 / 3`).
 *
 * Plain amounts delegate directly to `parseAmount` so existing strict parsing
 * rules (including locale-aware grouping and ambiguous-input refusal) remain
 * identical. No `eval` or `Function` is used.
 */
export function parseAmountExpression(input: string, locale?: Locale): number | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  // Fast path: no operator -> delegate directly to strict parseAmount.
  if (!/[+\-*/×÷]/.test(trimmed)) {
    return parseAmount(trimmed, locale);
  }

  // Tokenize alternating <operand> <op> <operand> ...
  const normalized = trimmed.replaceAll('×', '*').replaceAll('÷', '/');
  const tokens = normalized.split(/([+\-*/])/).map((s) => s.trim()).filter(Boolean);
  if (tokens.length < 3 || tokens.length % 2 === 0) return null;

  const first = parseOperand(tokens[0], locale);
  if (first === null) return null;

  // Two-pass precedence (* / before + -) using integer minor units for + / -.
  const values: number[] = [first];
  const ops: ('+' | '-')[] = [];

  for (let i = 1; i < tokens.length; i += 2) {
    const op = tokens[i];
    const rhs = parseOperand(tokens[i + 1], locale);
    if (rhs === null) return null;

    if (op === '*' || op === '/') {
      if (op === '/' && rhs === 0) return null;
      const prev = BigInt(values[values.length - 1]!);
      const next = op === '*'
        ? roundedRatio(prev * BigInt(rhs), MINOR_UNITS_PER_UNIT)
        : roundedRatio(prev * MINOR_UNITS_PER_UNIT, BigInt(rhs));
      if (!Number.isSafeInteger(next)) return null;
      values[values.length - 1] = next;
    } else if (op === '+' || op === '-') {
      ops.push(op);
      values.push(rhs);
    } else {
      return null;
    }
  }

  let acc = values[0]!;
  for (let i = 0; i < ops.length; i++) {
    acc = ops[i] === '+' ? acc + values[i + 1]! : acc - values[i + 1]!;
    if (!Number.isSafeInteger(acc)) return null;
  }

  const result = fromMinorUnits(acc);
  return toMinorUnits(result) === acc ? result : null;
}

export function hasArithmeticOperator(input: string): boolean {
  return /[+\-*/×÷]/.test(input.trim());
}
