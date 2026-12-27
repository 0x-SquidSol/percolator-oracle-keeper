/**
 * What still holds whichever ONE of the three providers is struck out. `said[i]`: every number that provider i has said. The one that is wrong is among those struck out, so [lo, hi] lies within what the right ones have said,
 * however wrong it is and whoever is silent. undefined: with somebody struck out nobody is left who has spoken. lo > hi: they do not agree yet.
 */
export function strike(said: readonly (readonly number[])[]): { lo: number; hi: number } | undefined {
  let lo = -Infinity, hi = Infinity;
  for (let out = 0; out < 3; out++) { const rest = said.flatMap((x, i) => (i === out ? [] : x)); if (!rest.length) return undefined; lo = Math.max(lo, Math.min(...rest)); hi = Math.min(hi, Math.max(...rest)); }
  return { lo, hi };
}
