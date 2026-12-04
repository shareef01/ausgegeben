import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  AA_TEXT_CONTRAST,
  contrastOn,
  contrastRatio,
  readableOn,
  resolveTheme,
  spacing,
  radius,
  themePalettes,
} from '@/theme/tokens';

const sharedTokens = JSON.parse(
  readFileSync(resolve(process.cwd(), '../design-tokens.json'), 'utf8'),
);

describe('contrastOn', () => {
  it('picks white on near-black fills', () => {
    expect(contrastOn('#09090B')).toBe('#FFFFFF');
  });

  it('picks dark ink on light rose expense (not white)', () => {
    expect(contrastOn('#FB7185')).toBe('#09090B');
    expect(contrastRatio('#09090B', '#FB7185')).toBeGreaterThan(
      contrastRatio('#FFFFFF', '#FB7185'),
    );
  });

  it('picks white on dark emerald income', () => {
    expect(contrastOn('#157A3A')).toBe('#FFFFFF');
  });

  it('picks white on lavender accent', () => {
    expect(contrastOn('#6D28D9')).toBe('#FFFFFF');
  });
});

describe('readableOn', () => {
  it('leaves colors that already pass untouched', () => {
    expect(readableOn('#157A3A', ['#FFFFFF'])).toBe('#157A3A');
  });

  it('darkens a mid-tone hue until it clears AA on a light surface', () => {
    const fixed = readableOn('#FB7185', ['#FFFFFF', '#F8F8FA']);
    expect(contrastRatio(fixed, '#FFFFFF')).toBeGreaterThanOrEqual(AA_TEXT_CONTRAST);
    expect(contrastRatio(fixed, '#F8F8FA')).toBeGreaterThanOrEqual(AA_TEXT_CONTRAST);
    // Hue survives the adjustment: it is still a rose, not gray or black.
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(fixed.slice(i, i + 2), 16));
    expect(r).toBeGreaterThan(g);
    expect(r).toBeGreaterThan(b);
  });

  it('lightens a hue until it clears AA on dark surfaces', () => {
    const fixed = readableOn('#3F1D2A', ['#09090B', '#121214']);
    expect(contrastRatio(fixed, '#09090B')).toBeGreaterThanOrEqual(AA_TEXT_CONTRAST);
  });
});

describe('theme palettes & shared design-tokens.json parity', () => {
  it('matches spacing and core radii from design-tokens.json', () => {
    for (const [k, v] of Object.entries(spacing)) {
      expect(sharedTokens.spacing[k], `spacing.${k}`).toBe(v);
    }
    expect(radius.xs).toBe(sharedTokens.radius.xs);
    expect(radius.sm).toBe(sharedTokens.radius.sm);
    expect(radius.md).toBe(sharedTokens.radius.md);
    expect(radius.card).toBe(sharedTokens.radius.card);
    expect(radius.xl).toBe(sharedTokens.radius.sheet);
    expect(radius.pill).toBe(sharedTokens.radius.pill);
  });

  it('matches every palette definition in design-tokens.json', () => {
    for (const [name, expected] of Object.entries<Record<string, unknown>>(sharedTokens.palettes)) {
      const actual = themePalettes[name];
      expect(actual, `missing palette ${name}`).toBeDefined();
      expect(actual.isDark).toBe(expected.isDark);
      expect(actual.primary).toBe(expected.primary);
      expect(actual.background).toBe(expected.background);
      expect(actual.surface).toBe(expected.surface);
      expect(actual.surfaceVariant).toBe(expected.surfaceVariant);
      expect(actual.outline).toBe(expected.outline);
      expect(actual.income).toBe(expected.income);
      expect(actual.expense).toBe(expected.expense);
    }
  });

  it('keeps every finance text token at WCAG AA on surface, variant, and page background', () => {
    for (const [name, palette] of Object.entries(themePalettes)) {
      const surfaces = [palette.surface, palette.surfaceVariant, palette.background];
      for (const token of ['incomeText', 'expenseText', 'transferText', 'errorText', 'warningText'] as const) {
        for (const surface of surfaces) {
          const ratio = contrastRatio(palette[token], surface);
          expect(
            ratio,
            `${name}.${token} (${palette[token]}) on ${surface} is ${ratio.toFixed(2)}:1`,
          ).toBeGreaterThanOrEqual(AA_TEXT_CONTRAST);
        }
      }
    }
  });

  it('keeps non-text outlines and chart fills at WCAG 2.2 AA 1.4.11 (>= 3.0:1) against card surface', () => {
    for (const [name, palette] of Object.entries(themePalettes)) {
      for (const token of ['outline', 'income', 'expense', 'warning'] as const) {
        const ratio = contrastRatio(palette[token], palette.surface);
        expect(
          ratio,
          `${name}.${token} (${palette[token]}) on surface ${palette.surface} is ${ratio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(3.0);
      }
    }
  });

  it('keeps sunset income and expense visually distinct in hue', () => {
    expect(themePalettes.sunset.income).toBe('#34D399');
    expect(themePalettes.sunset.income).not.toBe(themePalettes.sunset.primary);
    // Income is green-dominant (G > R) while expense is red-dominant (R > G).
    const [ir, ig] = [1, 3].map((i) => parseInt(themePalettes.sunset.income.slice(i, i + 2), 16));
    const [er, eg] = [1, 3].map((i) => parseInt(themePalettes.sunset.expense.slice(i, i + 2), 16));
    expect(ig).toBeGreaterThan(ir);
    expect(er).toBeGreaterThan(eg);
  });

  it('resolves high-contrast palettes at AAA (>= 7:1) text contrast', () => {
    const hcLight = resolveTheme('light', false, true);
    const hcDark = resolveTheme('dark', true, true);
    expect(hcLight).toBe(themePalettes.high_contrast_light);
    expect(hcDark).toBe(themePalettes.high_contrast_dark);
    for (const palette of [hcLight, hcDark]) {
      expect(contrastRatio(palette.onSurface, palette.surface)).toBeGreaterThanOrEqual(7.0);
      expect(contrastRatio(palette.onSurfaceVariant, palette.surface)).toBeGreaterThanOrEqual(7.0);
      expect(contrastRatio(palette.incomeText, palette.surface)).toBeGreaterThanOrEqual(7.0);
      expect(contrastRatio(palette.expenseText, palette.surface)).toBeGreaterThanOrEqual(7.0);
      expect(contrastRatio(palette.outline, palette.surface)).toBeGreaterThanOrEqual(4.5);
    }
  });
});
