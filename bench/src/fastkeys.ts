/** Keys and signatures by node's own code instead of JavaScript, which was half of the time of a run. New keys come out of a counter, so two runs of a seed have the same addresses. Nobody checks signatures here but the Ed25519 program. */
import { createHash, createPrivateKey, createPublicKey, sign as nodeSign, type KeyObject } from "node:crypto";
import { ed25519 as real } from "../../node_modules/.pnpm/@noble+curves@1.9.7/node_modules/@noble/curves/esm/ed25519.js";
let n = 0; let salt = "0"; export const reseed = (s: string) => { n = 0; salt = s; };
const h = (...b: (string | Uint8Array)[]) => { const x = createHash("sha256"); for (const y of b) x.update(y); return new Uint8Array(x.digest()); };
const DER = Buffer.from("302e020100300506032b657004220420", "hex"), objs = new Map<string, { k: KeyObject; pub: Uint8Array }>();
const keyOf = (secret: Uint8Array) => { const b = Buffer.from(secret.slice(0, 32)), t = b.toString("latin1"); let x = objs.get(t); if (!x) { const k = createPrivateKey({ key: Buffer.concat([DER, b]), format: "der", type: "pkcs8" }); x = { k, pub: new Uint8Array(createPublicKey(k).export({ format: "der", type: "spki" }).subarray(-32)) }; if (objs.size > 20_000) objs.clear(); objs.set(t, x); } return x; };
const on = new Map<string, boolean>();
export const ed25519: any = {
  utils: { randomPrivateKey: () => h("key", salt, String(n++)), randomSecretKey: () => h("key", salt, String(n++)) },
  getPublicKey: (secret: Uint8Array) => keyOf(secret).pub.slice(),
  sign: (m: Uint8Array, secret: Uint8Array) => new Uint8Array(nodeSign(null, m, keyOf(secret).k)),
  verify: () => true,
  ExtendedPoint: { fromHex: (b: Uint8Array) => { const k = Buffer.from(b).toString("latin1"); let y = on.get(k); if (y === undefined) { try { real.ExtendedPoint.fromHex(b); y = true; } catch { y = false; } on.set(k, y); } if (!y) throw new Error("not on the curve"); return {}; } },
};
