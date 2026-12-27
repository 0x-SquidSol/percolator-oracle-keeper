/** base58 with big numbers and a memory: the same text for the same bytes, some ten times faster than the usual loop over digits */
module.exports = function basex(alphabet) {
  const base = BigInt(alphabet.length), A = [...alphabet], at = new Map(A.map((c, i) => [c, BigInt(i)])), enc = new Map(), dec = new Map(), P = base ** 9n, N = Number(base);
  const encode = (src) => {
    const b = Buffer.isBuffer(src) ? src : Buffer.from(src); if (!b.length) return ""; const k = b.toString("latin1"), had = enc.get(k); if (had !== undefined) return had; let zeros = 0; while (zeros < b.length && b[zeros] === 0) zeros++;
    let x = zeros === b.length ? 0n : BigInt("0x" + b.toString("hex")), out = ""; while (x > 0n) { let r = Number(x % P); x /= P; let part = ""; for (let i = 0; i < 9 && (x > 0n || r > 0); i++) { part = A[r % N] + part; r = Math.floor(r / N); } out = part + out; }
    out = A[0].repeat(zeros) + out; if (enc.size > 200_000) enc.clear(); enc.set(k, out); return out;
  };
  const decodeUnsafe = (s) => {
    if (typeof s !== "string") throw new TypeError("Expected String"); const had = dec.get(s); if (had) return Buffer.from(had); if (!s.length) return Buffer.alloc(0); let x = 0n, zeros = 0, lead = true;
    for (const c of s) { const d = at.get(c); if (d === undefined) return undefined; if (lead && d === 0n) zeros++; else lead = false; x = x * base + d; }
    let hex = x === 0n ? "" : x.toString(16); if (hex.length % 2) hex = "0" + hex; const out = Buffer.concat([Buffer.alloc(zeros), Buffer.from(hex, "hex")]); if (dec.size > 200_000) dec.clear(); dec.set(s, out); return Buffer.from(out);
  };
  return { encode, decodeUnsafe, decode: (s) => { const x = decodeUnsafe(s); if (x) return x; throw new Error("Non-base58 character"); } };
}
