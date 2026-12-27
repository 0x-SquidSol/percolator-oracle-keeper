export interface SourceRecord { kind: string; id: string; price: number | null; time: number | null; state: string; used: boolean }
/** What one market contributes to a batch digest: every source read, the value built from them, and the entry posted. */
export interface MarketObs {
  market: string; feed: string; policyHash: string; unitExp: number;
  sources: SourceRecord[];
  value: { price: string; conf: string; pubTime: string; policyTag: number };
}
