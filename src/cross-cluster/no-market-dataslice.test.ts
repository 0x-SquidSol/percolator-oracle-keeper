/**
 * pr526-blind N1 / keeper-dlayer-1205: market-layout.ts tileMarketLayout is sound ONLY on full-account bytes. A prefix of a
 * longer row whose length equals a shorter row's length with the same n tiles as the shorter row (a 4107-B variant-D market
 * read through a 4,059-byte slice tiles as variant B; a Resolved D then decodes Live). No byte of the account can tell, so
 * the guarantee is held at the READ: no market account the keeper decodes may be fetched with `dataSlice`.
 *
 * This lint fails when a `dataSlice` appears in src/ outside the reviewed allowlist below. Each allowed site is NOT a market
 * decode (programdata ELF fingerprint, a fixed 176-byte header slice that never reaches a layout decoder, portfolio
 * close-ledger slices keyed by the portfolio's own length, and a keys-only discovery scan whose markets are then re-read in
 * full). Adding a new one means reviewing it against N1 and extending this list deliberately.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { MARKET_SIZE, PORTFOLIO_SIZE } from "../lean/rewrite/vendor/core2/index.js";
import { RELAY_CFG_SIZE } from "../lean/rewrite/vendor/companions/feedrelay.js";
import { LAUNCHER_CFG_SIZE } from "../lean/rewrite/vendor/companions/launcher.js";
import { RC_CFG_SIZE, REC_SIZE } from "../lean/rewrite/vendor/companions/risk.js";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");

/** file (relative to src/) -> number of `dataSlice` occurrences allowed, and why it is not a market decode. */
const ALLOWED: Record<string, { count: number; why: string }> = {
  "cross-cluster/s16ac-engine-gate.ts": { count: 1, why: "programdata ELF fingerprint (not a market account)" },
  "cross-cluster/pusher-role.ts": { count: 1, why: "176-byte wrapper header slice for the takeover gate; never passed to a layout decoder (asserted below)" },
  "cross-cluster/bankrupt-close-watch.ts": { count: 2, why: "PORTFOLIO close-ledger slices (dataSize-filtered by the portfolio length, offsets from the SDK portfolio table)" },
  "lean/liquidation.ts": { count: 1, why: "keys-only portfolio discovery (length 0, filtered by leg market); Lean markets/portfolios are then read whole with getMultipleAccountsInfo and decoded by the vendored percolator-lean parsers (not the v2.2 tiler)" },
  "lean/fastpath.ts": { count: 2, why: "keys-only (length 0) scan of Launcher MarketRecord accounts by cfg (type + one call); every new record is then read whole with getMultipleAccountsInfo and decoded; Core market accounts are never sliced" },
  "lean/rewrite/chain.ts": { count: 1, why: "the first 1,024 bytes of every account the rewrite-v1 keeper reads (a stranger can name a 10 MB account). Markets, portfolios and configs are taken by their exact length, all below 1,024 (asserted below), so a longer account comes as 1,024 bytes and is none of them; the clock and price messages are read at fixed places in front; the v2.2 tiler is not used there" },
  "lean/saver/reader.ts": { count: 4, why: "as chain.ts: the first 1,024 bytes of every account, and markets, portfolios and configs are taken by their exact length only, all below that; the list of all PORTFOLIOS (filtered by their length) brings the header and the first place of each; no list of markets is cut. The v2.2 tiler is not used there" },
  "lean/saver/e2e/sim.ts": { count: 4, why: "the simulated node of the saver's tests cuts a list as the real one does" },
  "lean/rewrite/e2e/world.ts": { count: 1, why: "the simulated node of the end-to-end tests cuts as the real one does" },
  "cross-cluster/v22/lifecycle.ts": { count: 1, why: "keys-only discovery scan (length 0); every market found is then read whole (batched getMultipleAccountsInfoAndContext) and decoded by buildV22MarketCtx" },
};

/** Market decoders that must never see a sliced account. */
const MARKET_DECODER_MODULES = ["market-layout", "market-state", "wrapper-market-group-offset", "v22/market", "positioned-refresh", "push-deadline"];

function walk(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (n === "node_modules" || n === "__fixtures__") continue;
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith(".ts") && !p.endsWith(".test.ts") && !p.endsWith("test-helpers.ts")) out.push(p);
  }
  return out;
}

/** Occurrences of the token `dataSlice` outside comments. */
function codeDataSlices(text: string): number {
  const noBlock = text.replace(/\/\*[\s\S]*?\*\//g, "");
  return noBlock
    .split("\n")
    .map((l) => l.replace(/\/\/.*$/, ""))
    .reduce((n, l) => n + (l.match(/\bdataSlice\b/g)?.length ?? 0), 0);
}

describe("N1 lint: no market account read uses dataSlice (the tiler is only sound on full-account bytes)", () => {
  const files = walk(SRC);
  it("every dataSlice in src/ is on the reviewed allowlist, with the reviewed count (exact)", () => {
    const found: Record<string, number> = {};
    for (const f of files) {
      const n = codeDataSlices(readFileSync(f, "utf8"));
      if (n > 0) found[relative(SRC, f)] = n;
    }
    const unexpected = Object.entries(found).filter(([f, n]) => !ALLOWED[f] || n !== ALLOWED[f].count);
    assert.deepEqual(unexpected, [], `new dataSlice site(s): review against N1 (market-layout.ts "SOUND ONLY ON FULL-ACCOUNT BYTES") before allowing: ${JSON.stringify(unexpected)}`);
    for (const f of Object.keys(ALLOWED)) assert.ok(found[f] !== undefined, `allowlisted ${f} no longer slices: shrink the allowlist`);
  });
  it("the allowlisted files do not import a market layout decoder (a slice there can never reach tileMarketLayout)", () => {
    for (const f of Object.keys(ALLOWED)) {
      const text = readFileSync(join(SRC, f), "utf8");
      const imports = [...text.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
      for (const mod of MARKET_DECODER_MODULES) {
        if (f === "cross-cluster/v22/lifecycle.ts" || f === "cross-cluster/bankrupt-close-watch.ts") continue; // checked below
        assert.ok(!imports.some((i) => i.endsWith(`/${mod}.ts`) || i === `./${mod}.ts`), `${f} imports ${mod}`);
      }
    }
  });
  it("lean/rewrite: the slice is longer than every account it accepts, and nothing there uses a market layout decoder", () => {
    const most = Number(/const MOST_BYTES = ([\d_]+);/.exec(readFileSync(join(SRC, "lean/rewrite/chain.ts"), "utf8"))![1].replace(/_/g, "")); for (const n of [MARKET_SIZE, PORTFOLIO_SIZE, RELAY_CFG_SIZE, LAUNCHER_CFG_SIZE, RC_CFG_SIZE, REC_SIZE, 134 /* Pyth */, 40 /* clock */]) assert.ok(n < most, `${n}`);
    for (const f of files.filter((x) => relative(SRC, x).startsWith("lean/rewrite/"))) for (const mod of MARKET_DECODER_MODULES) assert.ok(![...readFileSync(f, "utf8").matchAll(/from\s+"([^"]+)"/g)].some((m) => m[1].includes(`/${mod}.`)), `${f} imports ${mod}`);
  });
  it("v22/lifecycle.ts slices only to length 0 (keys only), and loads each discovered market whole", () => {
    const t = readFileSync(join(SRC, "cross-cluster/v22/lifecycle.ts"), "utf8");
    const slices = [...t.matchAll(/dataSlice:\s*\{\s*offset:\s*(\w+),\s*length:\s*(\w+)\s*\}/g)];
    assert.ok(slices.length >= 1);
    for (const s of slices) assert.equal(s[2], "0", `lifecycle slice ${s[0]} must be keys-only`);
    // each discovered market is read whole: one batched getMultipleAccountsInfoAndContext (no slice option), then buildV22MarketCtx
    assert.match(t, /getMultipleAccountsInfoAndContext\(keys, "processed"\)/);
    assert.match(t, /buildV22MarketCtx\(\{ marketAddress: addr/);
  });
  it("bankrupt-close-watch.ts slices PORTFOLIOS only (dataSize = the portfolio length) and reads the market with a full fetch", () => {
    const t = readFileSync(join(SRC, "cross-cluster/bankrupt-close-watch.ts"), "utf8");
    assert.equal((t.match(/dataSize:\s*layout\.accountLen/g) ?? []).length >= 2, true);
    assert.match(t, /getMultipleAccountsInfo\(\[market\], "confirmed"\)/);
  });
  it("the market loaders fetch whole accounts (no slice option in v22/market.ts loadV22Market, creator-fee-payee, auth-mark-pusher)", () => {
    for (const f of ["cross-cluster/v22/market.ts", "cross-cluster/creator-fee-payee.ts", "cross-cluster/auth-mark-pusher.ts", "cross-cluster/recovery-cranker.ts", "cross-cluster/push-deadline.ts"]) {
      assert.equal(codeDataSlices(readFileSync(join(SRC, f), "utf8")), 0, f);
    }
  });
});
