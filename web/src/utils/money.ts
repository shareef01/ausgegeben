/** Exact cent-domain arithmetic for the currencies this app supports (all 2 decimals). */
export const toMinorUnits = (amount: number): number => {
  if (!Number.isFinite(amount)) return 0;
  const rounded = Math.round(amount * 100);
  return Object.is(rounded, -0) ? 0 : rounded;
};

export const fromMinorUnits = (minor: number): number => {
  if (!Number.isFinite(minor)) return 0;
  const value = minor / 100;
  return Object.is(value, -0) ? 0 : value;
};
