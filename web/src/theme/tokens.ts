/** Design tokens mirrored from Android Color.kt + ThemePalettes.kt + AppTheme.kt */

export const spacing = {
  xxs: 4,
  xs: 8,
  sm: 12,
  md: 16,
  lg: 24,
  xl: 32,
  xxl: 40,
} as const;

export const radius = {
  xs: 4,
  sm: 6,
  md: 10,
  card: 16,
  xl: 24,
  pill: 999,
} as const;

/** Shared semantic finance colors (synced with design-tokens.json & Android Color.kt) */
const INCOME_DARK = '#10B981';
const INCOME_LIGHT = '#157A3A';
const EXPENSE_DARK = '#FB7185';
const EXPENSE_LIGHT = '#C81E45';
const WARNING_DARK = '#F59E0B';
const WARNING_LIGHT = '#B45309';
const TRANSFER_DARK = '#94A3B8';
const TRANSFER_LIGHT = '#475569';
const FOCUS_DARK = '#60A5FA';
const FOCUS_LIGHT = '#1D4ED8';

export interface ThemePalette {
  primary: string;
  onPrimary: string;
  background: string;
  onBackground: string;
  surface: string;
  onSurface: string;
  surfaceVariant: string;
  onSurfaceVariant: string;
  outline: string;
  error: string;
  income: string;
  incomeLight: string;
  expense: string;
  transfer: string;
  /** WCAG-AA-safe variants of the finance hues, for text/icons on surfaces. */
  incomeText: string;
  expenseText: string;
  transferText: string;
  errorText: string;
  /** Amber "projected to exceed budget" state; warningText is its AA-safe sibling. */
  warning: string;
  warningText: string;
  focusRing: string;
  isDark: boolean;
}

function channelLin(c: number): number {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

/** Relative luminance 0–1 for #RRGGBB */
export function relativeLuminance(hex: string): number {
  const h = hex.replace('#', '');
  if (h.length !== 6) return 0;
  const r = channelLin(parseInt(h.slice(0, 2), 16));
  const g = channelLin(parseInt(h.slice(2, 4), 16));
  const b = channelLin(parseInt(h.slice(4, 6), 16));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio between two #RRGGBB colors */
export function contrastRatio(a: string, b: string): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Ink on filled chips/buttons — pick dark or white by actual contrast,
 * not a luminance gate (mid pinks like #FB7185 fail with white).
 */
export function contrastOn(fill: string): string {
  const dark = '#09090B';
  const light = '#FFFFFF';
  return contrastRatio(dark, fill) >= contrastRatio(light, fill) ? dark : light;
}

/** WCAG 2.2 AA minimum for normal-size body text. */
export const AA_TEXT_CONTRAST = 4.5;

function parseHex(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  return [
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16),
  ];
}

function toHex(r: number, g: number, b: number): string {
  const part = (v: number) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0');
  return `#${part(r)}${part(g)}${part(b)}`.toUpperCase();
}

/** Linear sRGB mix: t=0 returns `from`, t=1 returns `to`. */
export function mixHex(from: string, to: string, t: number): string {
  const [r1, g1, b1] = parseHex(from);
  const [r2, g2, b2] = parseHex(to);
  return toHex(r1 + (r2 - r1) * t, g1 + (g2 - g1) * t, b1 + (b2 - b1) * t);
}

/**
 * The semantic finance hues (#FB7185 expense, #10B981 income) are tuned as fills
 * and chart accents. Used directly as *text* on light surfaces they miss WCAG AA
 * (rose-on-white is ~2.7:1), which made every expense amount and destructive
 * action hard to read. This walks the hue toward black (on light surfaces) or
 * white (on dark surfaces) in small steps until it clears AA against every
 * background it can land on, so the shipped palette keeps its identity without
 * failing contrast. Fills keep using the untouched base token.
 */
export function readableOn(color: string, backgrounds: string[], target = AA_TEXT_CONTRAST): string {
  const worst = (candidate: string) =>
    Math.min(...backgrounds.map((bg) => contrastRatio(candidate, bg)));
  if (worst(color) >= target) return color;
  const lighter = backgrounds.every((bg) => relativeLuminance(bg) < 0.5);
  const toward = lighter ? '#FFFFFF' : '#000000';
  for (let step = 1; step <= 50; step += 1) {
    const candidate = mixHex(color, toward, step / 50);
    if (worst(candidate) >= target) return candidate;
  }
  return toward;
}

/**
 * Matches Android financeIncomeColor():
 * light → IncomeGreenLight; dark + near-white primary → IncomeGreen; else primary.
 */
function resolveIncome(isDark: boolean, primary: string): string {
  if (!isDark) return INCOME_LIGHT;
  return relativeLuminance(primary) > 0.82 ? INCOME_DARK : primary;
}

/**
 * Fill in the AA-safe text variants once every surface color is known. Cards sit
 * on `surface`, page text on `background`, and some chips on `surfaceVariant`, so
 * all three have to pass for a color to be safe for text anywhere in the app.
 */
function applyReadableTextTokens(palette: ThemePalette): void {
  const surfaces = [palette.surface, palette.surfaceVariant, palette.background];
  palette.incomeText = readableOn(palette.income, surfaces);
  // Leave room for the slightly darker or lighter translucent chip surfaces.
  palette.expenseText = readableOn(palette.expense, surfaces, 4.7);
  palette.transferText = readableOn(palette.transfer, surfaces);
  palette.errorText = readableOn(palette.error, surfaces);
  palette.warningText = readableOn(palette.warning, surfaces);
}

const baseDark = (overrides: Partial<ThemePalette> = {}): ThemePalette => {
  const primary = overrides.primary ?? '#F8FAFC';
  const merged: ThemePalette = {
    primary,
    onPrimary: '#0B0D10',
    background: '#0B0D10',
    onBackground: '#F8FAFC',
    surface: '#12151A',
    onSurface: '#F8FAFC',
    surfaceVariant: '#1B2028',
    onSurfaceVariant: '#A8B0BC',
    outline: '#5E697D',
    error: EXPENSE_DARK,
    income: INCOME_DARK,
    incomeLight: INCOME_DARK,
    expense: EXPENSE_DARK,
    transfer: TRANSFER_DARK,
    incomeText: INCOME_DARK,
    expenseText: EXPENSE_DARK,
    transferText: TRANSFER_DARK,
    errorText: EXPENSE_DARK,
    warning: WARNING_DARK,
    warningText: WARNING_DARK,
    focusRing: FOCUS_DARK,
    isDark: true,
    ...overrides,
  };
  // Only fall back to resolveIncome when palette did not specify an explicit income hue
  if (!overrides.income) merged.income = resolveIncome(true, merged.primary);
  merged.incomeLight = merged.income;
  if (!overrides.expense) merged.expense = merged.error;
  if (!overrides.transfer) merged.transfer = TRANSFER_DARK;
  if (!overrides.focusRing) merged.focusRing = FOCUS_DARK;
  applyReadableTextTokens(merged);
  return merged;
};

const baseLight = (overrides: Partial<ThemePalette> = {}): ThemePalette => {
  const merged: ThemePalette = {
    primary: '#0F172A',
    onPrimary: '#FFFFFF',
    background: '#FFFFFF',
    onBackground: '#0F172A',
    surface: '#FFFFFF',
    onSurface: '#0F172A',
    surfaceVariant: '#F4F5F7',
    onSurfaceVariant: '#475569',
    outline: '#8B93A1',
    error: EXPENSE_LIGHT,
    income: INCOME_LIGHT,
    incomeLight: INCOME_LIGHT,
    expense: EXPENSE_LIGHT,
    transfer: TRANSFER_LIGHT,
    incomeText: INCOME_LIGHT,
    expenseText: EXPENSE_LIGHT,
    transferText: TRANSFER_LIGHT,
    errorText: EXPENSE_LIGHT,
    warning: WARNING_LIGHT,
    warningText: WARNING_LIGHT,
    focusRing: FOCUS_LIGHT,
    isDark: false,
    ...overrides,
  };
  if (!overrides.income) merged.income = resolveIncome(false, merged.primary);
  merged.incomeLight = merged.income;
  if (!overrides.expense) merged.expense = merged.error;
  if (!overrides.transfer) merged.transfer = TRANSFER_LIGHT;
  if (!overrides.focusRing) merged.focusRing = FOCUS_LIGHT;
  applyReadableTextTokens(merged);
  return merged;
};

/** Exact mirrors of design-tokens.json and Android ThemePalettes.kt */
export const themePalettes: Record<string, ThemePalette> = {
  dark: baseDark(),
  light: baseLight(),
  amoled: baseDark({
    primary: '#FFFFFF',
    onPrimary: '#000000',
    background: '#000000',
    onBackground: '#FFFFFF',
    surface: '#070709',
    onSurface: '#FFFFFF',
    surfaceVariant: '#121216',
    onSurfaceVariant: '#A5A5B0',
    outline: '#5C5C68',
  }),
  midnight: baseDark({
    primary: '#8AB4FF',
    onPrimary: '#070B1A',
    background: '#070B1A',
    onBackground: '#F8FAFC',
    surface: '#0D1326',
    onSurface: '#F8FAFC',
    surfaceVariant: '#17203A',
    onSurfaceVariant: '#AAB4CF',
    outline: '#546590',
    error: '#FF8A9A',
    income: '#34D399',
    warning: '#FBBF24',
    focusRing: '#8AB4FF',
  }),
  ocean: baseDark({
    primary: '#56D6C9',
    onPrimary: '#061412',
    background: '#061412',
    onBackground: '#F4FBF9',
    surface: '#0B1F1D',
    onSurface: '#F4FBF9',
    surfaceVariant: '#12332F',
    onSurfaceVariant: '#A0C7C1',
    outline: '#487E77',
    error: '#FF8F80',
    income: '#56D6C9',
    warning: '#FBBF24',
    transfer: '#94B8B4',
    focusRing: '#56D6C9',
  }),
  forest: baseDark({
    primary: '#22C55E',
    onPrimary: '#040F0A',
    background: '#040F0A',
    onBackground: '#F2FBF5',
    surface: '#0B2416',
    onSurface: '#F2FBF5',
    surfaceVariant: '#11321F',
    onSurfaceVariant: '#9ABFA4',
    outline: '#3D7A53',
    error: '#F97373',
    income: '#22C55E',
    warning: '#FBBF24',
    transfer: '#94B8A1',
    focusRing: '#4ADE80',
  }),
  sunset: baseDark({
    primary: '#FF9F6E',
    onPrimary: '#190B10',
    background: '#190B10',
    onBackground: '#FFF7F5',
    surface: '#271119',
    onSurface: '#FFF7F5',
    surfaceVariant: '#3B1A23',
    onSurfaceVariant: '#E6B2A8',
    outline: '#9A5B67',
    error: '#FF7A85',
    // Keep income distinctly emerald-teal so it never collides with warm coral expenses.
    income: '#34D399',
    warning: '#FBBF24',
    transfer: '#C7A6B0',
    focusRing: '#FF9F6E',
  }),
  lavender: baseLight({
    primary: '#6D28D9',
    onPrimary: '#FFFFFF',
    background: '#FCFAFF',
    onBackground: '#1E1B2E',
    surface: '#FFFFFF',
    onSurface: '#1E1B2E',
    surfaceVariant: '#F3EEFF',
    onSurfaceVariant: '#514766',
    outline: '#8C7FAE',
    error: '#C81E45',
    transfer: '#514766',
    focusRing: '#6D28D9',
  }),
  soft_light: baseLight({
    primary: '#73553C',
    onPrimary: '#FFFFFF',
    background: '#FAF7F2',
    onBackground: '#1D1A17',
    surface: '#FFFCF7',
    onSurface: '#1D1A17',
    surfaceVariant: '#EFE7DA',
    onSurfaceVariant: '#55483B',
    outline: '#8E7E6E',
    error: '#B91C1C',
    transfer: '#55483B',
    focusRing: '#73553C',
  }),
  high_contrast_light: baseLight({
    primary: '#000000',
    onPrimary: '#FFFFFF',
    background: '#FFFFFF',
    onBackground: '#000000',
    surface: '#FFFFFF',
    onSurface: '#000000',
    surfaceVariant: '#EFEFF2',
    onSurfaceVariant: '#1C1C21',
    outline: '#40404A',
    error: '#9B0022',
    income: '#005A2B',
    expense: '#9B0022',
    warning: '#8A3C00',
    transfer: '#27272E',
    focusRing: '#0038A8',
  }),
  high_contrast_dark: baseDark({
    primary: '#FFFFFF',
    onPrimary: '#000000',
    background: '#000000',
    onBackground: '#FFFFFF',
    surface: '#000000',
    onSurface: '#FFFFFF',
    surfaceVariant: '#141418',
    onSurfaceVariant: '#E8E8EE',
    outline: '#A8A8B8',
    error: '#FF8FA3',
    income: '#4ADE80',
    expense: '#FF8FA3',
    warning: '#FCD34D',
    transfer: '#D4D4DE',
    focusRing: '#60A5FA',
  }),
};

export function resolveTheme(mode: string, systemDark: boolean, highContrast = false): ThemePalette {
  const base = mode === 'system'
    ? (systemDark ? themePalettes.dark : themePalettes.light)
    : (themePalettes[mode] ?? themePalettes.dark);
  if (highContrast) {
    return base.isDark ? themePalettes.high_contrast_dark : themePalettes.high_contrast_light;
  }
  return base;
}

/** Last chosen theme mode — applied before React mounts so light UI doesn’t FOUC dark. */
export const THEME_STORAGE_KEY = 'ausgegeben-theme-mode';
/** Local-device accessibility preference (does not alter cloud-synced themeMode). */
export const HIGH_CONTRAST_STORAGE_KEY = 'ausgegeben-high-contrast';
/** Local-device visual privacy preference for concealing sensitive monetary amounts. */
export const PRIVACY_MODE_STORAGE_KEY = 'ausgegeben-privacy-mode';

const VALID_STORED_THEMES = new Set([
  'system',
  'light',
  'dark',
  'amoled',
  'midnight',
  'ocean',
  'forest',
  'sunset',
  'lavender',
  'soft_light',
]);

export function readStoredHighContrast(): boolean {
  try {
    return localStorage.getItem(HIGH_CONTRAST_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

export function writeStoredHighContrast(enabled: boolean): void {
  try {
    if (enabled) localStorage.setItem(HIGH_CONTRAST_STORAGE_KEY, 'true');
    else localStorage.removeItem(HIGH_CONTRAST_STORAGE_KEY);
  } catch {
    // Ignore quota / private-mode failures
  }
}

export function readStoredPrivacyMode(): boolean {
  try {
    return localStorage.getItem(PRIVACY_MODE_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

export function writeStoredPrivacyMode(enabled: boolean): void {
  try {
    if (enabled) localStorage.setItem(PRIVACY_MODE_STORAGE_KEY, 'true');
    else localStorage.removeItem(PRIVACY_MODE_STORAGE_KEY);
  } catch {
    // Ignore quota / private-mode failures
  }
}

export function readStoredThemeMode(): string {
  try {
    const v = localStorage.getItem(THEME_STORAGE_KEY);
    if (v && VALID_STORED_THEMES.has(v)) return v;
  } catch {
    // Ignore quota / private-mode failures
  }
  return 'system';
}

export function writeStoredThemeMode(mode: string): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, mode);
  } catch {
    // Ignore quota / private-mode failures
  }
}

export function resolvedThemeName(mode: string, systemDark: boolean): string {
  if (mode === 'system') return systemDark ? 'dark' : 'light';
  return mode;
}

/** Call once from main.tsx before createRoot. */
export function bootstrapTheme(): void {
  const mode = readStoredThemeMode();
  const systemDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  const prefersMoreContrast = window.matchMedia('(prefers-contrast: more)').matches;
  const highContrast = readStoredHighContrast() || prefersMoreContrast;
  applyTheme(resolveTheme(mode, systemDark, highContrast), highContrast);
  document.documentElement.dataset.themeName = resolvedThemeName(mode, systemDark);
}

/** Theme chrome accent = Material primary (Android) */
export function brandAccent(palette: ThemePalette): string {
  return palette.primary;
}

export function financeIncome(palette: ThemePalette): string {
  return palette.income;
}

// Bumped by every applyTheme(). Charts that bake resolved colours into data (gradient stops,
// `segmentColor`, the "other" swatch) memoise on it, otherwise a theme switch leaves them
// painted in the previous palette until something else re-renders them.
let themeRevision = 0;
const themeListeners = new Set<() => void>();

export function subscribeThemeRevision(listener: () => void): () => void {
  themeListeners.add(listener);
  return () => themeListeners.delete(listener);
}

export function getThemeRevision(): number {
  return themeRevision;
}

export function applyTheme(palette: ThemePalette, highContrast = false): void {
  const root = document.documentElement;
  const accent = brandAccent(palette);
  const onIncome = contrastOn(palette.income);
  const onExpense = contrastOn(palette.expense);
  const onTransfer = contrastOn(palette.transfer);
  const onAccent = contrastOn(accent);

  root.style.setProperty('--color-primary', palette.primary);
  root.style.setProperty('--color-on-primary', palette.onPrimary);
  root.style.setProperty('--color-background', palette.background);
  root.style.setProperty('--color-on-background', palette.onBackground);
  root.style.setProperty('--color-surface', palette.surface);
  root.style.setProperty('--color-on-surface', palette.onSurface);
  root.style.setProperty('--color-surface-variant', palette.surfaceVariant);
  root.style.setProperty('--color-on-surface-variant', palette.onSurfaceVariant);
  root.style.setProperty('--color-outline', palette.outline);
  root.style.setProperty('--color-error', palette.error);
  root.style.setProperty('--color-income', palette.income);
  root.style.setProperty('--color-income-light', palette.incomeLight);
  root.style.setProperty('--color-expense', palette.expense);
  root.style.setProperty('--color-transfer', palette.transfer);
  // AA-safe siblings of the finance fills — use these for text and icons.
  root.style.setProperty('--color-income-text', palette.incomeText);
  root.style.setProperty('--color-expense-text', palette.expenseText);
  root.style.setProperty('--color-transfer-text', palette.transferText);
  root.style.setProperty('--color-error-text', palette.errorText);
  root.style.setProperty('--color-warning', palette.warning);
  root.style.setProperty('--color-warning-text', palette.warningText);
  root.style.setProperty('--color-accent', accent);
  root.style.setProperty('--color-on-accent', onAccent);
  root.style.setProperty('--color-focus', palette.focusRing);

  root.style.setProperty('--color-label-muted', palette.onSurfaceVariant);
  root.style.setProperty('--color-placeholder', palette.onSurfaceVariant);
  root.style.setProperty('--color-balance-positive', palette.incomeText);
  root.style.setProperty('--color-balance-negative', palette.expenseText);
  root.style.setProperty('--color-stat-value', palette.onBackground);
  root.style.setProperty('--color-on-income', onIncome);
  root.style.setProperty('--color-on-expense', onExpense);
  root.style.setProperty('--color-on-transfer', onTransfer);
  root.style.setProperty('--surface-raised', palette.surfaceVariant);
  root.style.setProperty('--state-hover', `color-mix(in srgb, ${palette.onSurface} 5%, transparent)`);
  root.style.setProperty('--state-pressed', `color-mix(in srgb, ${palette.onSurface} 9%, transparent)`);
  root.style.setProperty('--border-control', palette.outline);

  if (highContrast) {
    root.style.setProperty('--glass-bg', palette.surface);
    root.style.setProperty('--glass-border', palette.outline);
    root.style.setProperty('--glass-bg-elevated', palette.surface);
    root.style.setProperty('--surface-border', palette.outline);
    root.style.setProperty('--hairline-border', palette.outline);
    root.style.setProperty('--hairline-divider', palette.outline);
    root.style.setProperty('--overlay-scrim', palette.isDark ? 'rgba(0, 0, 0, 0.88)' : 'rgba(0, 0, 0, 0.62)');
    root.style.setProperty('--shadow-elevated', `0 0 0 1.5px ${palette.outline}`);
    root.style.setProperty('--shadow-nav-pill', `0 0 0 1.5px ${palette.outline}`);
  } else if (palette.isDark) {
    root.style.setProperty('--glass-bg', palette.surface);
    root.style.setProperty('--glass-border', `color-mix(in srgb, ${palette.outline} 42%, transparent)`);
    root.style.setProperty('--glass-bg-elevated', palette.surface);
    root.style.setProperty('--surface-border', `color-mix(in srgb, ${palette.outline} 38%, transparent)`);
    root.style.setProperty('--hairline-border', `color-mix(in srgb, ${palette.outline} 34%, transparent)`);
    root.style.setProperty('--hairline-divider', `color-mix(in srgb, ${palette.outline} 26%, transparent)`);
    root.style.setProperty('--overlay-scrim', 'rgba(0, 0, 0, 0.78)');
    root.style.setProperty('--shadow-elevated', '0 10px 32px rgba(0, 0, 0, 0.45)');
    root.style.setProperty('--shadow-nav-pill', '0 0 0 1px rgba(255, 255, 255, 0.08), 0 8px 24px rgba(0, 0, 0, 0.45)');
  } else {
    root.style.setProperty('--glass-bg', palette.surface);
    root.style.setProperty('--glass-border', `color-mix(in srgb, ${palette.outline} 42%, transparent)`);
    root.style.setProperty('--glass-bg-elevated', palette.surface);
    root.style.setProperty('--surface-border', `color-mix(in srgb, ${palette.outline} 38%, transparent)`);
    root.style.setProperty('--hairline-border', `color-mix(in srgb, ${palette.outline} 34%, transparent)`);
    root.style.setProperty('--hairline-divider', `color-mix(in srgb, ${palette.outline} 24%, transparent)`);
    root.style.setProperty('--overlay-scrim', 'rgba(15, 23, 42, 0.45)');
    root.style.setProperty(
      '--shadow-elevated',
      '0 8px 24px rgba(15, 23, 42, 0.07), 0 0 0 1px rgba(15, 23, 42, 0.05)',
    );
    root.style.setProperty(
      '--shadow-nav-pill',
      '0 0 0 1px rgba(15, 23, 42, 0.06), 0 8px 24px rgba(15, 23, 42, 0.08)',
    );
  }

  root.style.setProperty('--gradient-income', palette.income);
  root.style.setProperty('--gradient-expense', palette.expense);
  root.style.setProperty('--gradient-warning', palette.warning);
  root.style.setProperty('--hero-balance-gradient', palette.onBackground);
  root.style.setProperty('--hero-balance-glow', 'transparent');
  root.style.setProperty('--shadow-accent-glow', 'none');

  root.dataset.theme = palette.isDark ? 'dark' : 'light';
  if (highContrast) root.dataset.highContrast = 'true';
  else delete root.dataset.highContrast;
  // Paint html/#root/body — cold-start CSS can leave #root black when OS is dark
  // even after the user picks a light theme.
  root.style.backgroundColor = palette.background;
  root.style.colorScheme = palette.isDark ? 'dark' : 'light';
  if (document.body) document.body.style.backgroundColor = palette.background;
  const appRoot = document.getElementById('root');
  if (appRoot) appRoot.style.backgroundColor = palette.background;
  document.querySelectorAll('meta[name="theme-color"]').forEach((meta) => {
    meta.setAttribute('content', palette.background);
  });

  themeRevision += 1;
  themeListeners.forEach((listener) => listener());
}
