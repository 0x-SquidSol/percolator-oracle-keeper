/** When a keeper passes. The yardstick is `fair`: the best plan that could be found with HALF of the requests (the other half is for reading), at the same prices. */
import type { Result } from "./run.js";
export interface Want { /** seconds a mark of ours may stand still */ stall?: number; /** dollars held in a user's market */ held?: number; /** lamports */ spent?: number; /** the pools must have so many percent of their money left, at the worst moment */ pool?: number; /** nothing else is judged */ only?: boolean; /** only the first group is judged, and by what it would have when served at once: the others can not be helped */ him?: boolean }
/** longest wait that is allowed when the budget would allow a shorter one: a sixth of the time from the margin to broke at the speed limit */
export const WAIT = 15;
/** slots that a pool's mark may stand still where nobody else cranks: what the saver promises. Without it a keeper that does nothing passes there, because nobody is under his line at a mark that never moves */
export const STILL = 75;
export function verdict(r: Result, want: Want = {}): string[] {
  const bad: string[] = [], f = r.fair; if (r.still > STILL) bad.push(`the mark of a pool stands still for ${r.still} slots (limit ${STILL})`); if (r.error) bad.push(`error: ${r.error.slice(0, 160)}`); if (!r.conserved) bad.push("the books do not add up"); if (r.unknown.length) bad.push(`asks the node for ${r.unknown.join()}, which the bench does not know`);
  const g = r.groups[0]; if (want.him) { if (g.starved) bad.push(`${g.starved} of ${g.n} starved`); if (g.kept < g.ideal * 0.9 - 5) bad.push(`he keeps $${g.kept} (possible: $${g.ideal})`); if (g.longest > WAIT) bad.push(`he waits ${g.longest} s`); }
  else if (!want.only) {
  if (r.debt > f.debt + Math.max(1, r.stake * 0.0005)) bad.push(`debts of $${r.debt} (possible: $${f.debt})`); if (r.starved > f.starved) bad.push(`${r.starved} starved (possible: ${f.starved})`);
  if (r.lost > f.lost + Math.max(5, r.ideal * 0.1)) bad.push(`traders lose $${r.lost} by waiting (possible: $${f.lost})`); if (r.longest > Math.max(WAIT, f.longest * 1.5)) bad.push(`somebody waits ${r.longest} s (possible: ${f.longest} s)`); if (r.ended > 0 && f.debt === 0) bad.push(`${r.ended} market(s) ended`);
  }
  if (want.pool !== undefined && r.pool < want.pool) bad.push(`a pool has ${r.pool} % of its money left (limit ${want.pool} %)`); if (want.stall !== undefined && r.stall > want.stall) bad.push(`a mark of ours stands still for ${r.stall} s (limit ${want.stall})`); if (want.held !== undefined && r.held > want.held) bad.push(`$${r.held} held in a user's market (limit $${want.held})`); if (want.spent !== undefined && r.spent > want.spent) bad.push(`${r.spent} lamports spent (limit ${want.spent})`); return bad;
}
