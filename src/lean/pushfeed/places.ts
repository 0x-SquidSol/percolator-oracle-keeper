/**
 * Who has a place: the one rule, for all tokens of a price robot. Nothing else decides who is served.
 *
 * A place is HELD. Who has one keeps it until its feed is no longer awake (and a feed whose market has positions is awake), whatever others come, cost, open or close, and however long they wait: nobody's place is worked out again.
 * Only places that are free are given out: to those that wait with positions (they had a place once), then to who has been awake for longest, and only to who fits.
 * So that nobody has to leave when it turns out what a token costs, its place is given at the most that it can cost, until two providers have said what its pools are.
 *
 * Who has a place is known from the list and from nothing else: it is not to be worked out from the chain, which does not say it. So a robot without its list does not start in a house that may be full (user-feeds.ts, `start`); it is given one.
 * Of those that have a place somebody leaves only when all together are surely more than `most`: the settings were changed. Then it is who got theirs last; a launch market never.
 */
export interface Most { tokens: number; accounts: number }
/** a feed that is awake; `pos`: its market has open positions; `since`: unix s from when it has been awake */
export interface Awake { f: string; pos: boolean; since: number }
export interface Rule { most: Most; /** always served, there or not: the launch markets */ first: string[]; /** the accounts of its pools, at least and at most (the same once they are known); undefined = this feed is not there */ cost(f: string): [number, number] | undefined }

export class Places {
  /** who has a place, in the order in which they were given: this is what the store holds */
  held: string[] = [];
  constructor(private o: Rule, /** the largest cost there is */ private dearest: number) {}

  /** who is served, in the order of their places; `waiting` = who gets, in this order, what is free */
  seats(waiting: Awake[] = []): { served: string[]; taken: number; accounts: number } {
    const { most, first } = this.o, served = [...first]; let least = 0, kept = 0;
    const cost = (f: string) => this.o.cost(f) ?? [this.dearest, this.dearest] as const; for (const f of first) { const [lo, hi] = cost(f); least += lo; kept += hi; }
    const take = (f: string, sure: boolean) => { const [lo, hi] = cost(f); if (served.length >= most.tokens || (sure ? kept + hi : least + lo) > most.accounts) return; served.push(f); least += lo; kept += hi; };
    for (const f of this.held) if (!first.includes(f)) take(f, false);
    for (const w of waiting) take(w.f, true);
    return { served, taken: served.length, accounts: Math.min(kept, most.accounts) };
  }
  /** do all of these take less than half of the tokens and of the accounts, at the most that they can cost? */
  half(all: string[]): boolean { const { most, first } = this.o, l = [...new Set([...first, ...all])]; return 2 * l.length < most.tokens && 2 * l.reduce((n, f) => n + (this.o.cost(f)?.[1] ?? this.dearest), 0) < most.accounts; }
  /** Takes back the places of those that are not among `awake`, and gives out what is free */
  give(awake: Awake[]): void {
    const on = new Set(awake.map((a) => a.f)), { first } = this.o; this.held = this.held.filter((f) => on.has(f) || first.includes(f));
    const has = new Set([...first, ...this.held]), waiting = awake.filter((a) => !has.has(a.f)).sort((a, b) => Number(b.pos) - Number(a.pos) || a.since - b.since || (a.f < b.f ? -1 : 1));
    this.held = this.seats(waiting).served;
  }
}
