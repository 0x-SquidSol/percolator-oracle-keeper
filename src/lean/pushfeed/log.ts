/** Log lines for the PushFeed robot: every line starts with `PFP <EVENT>` so alert rules can grep it. No text of anybody else is ever written: it may quote the address, with a key in it, that it was asked at. */
export type Log = (line: string) => void;
/** an error of our own words */
export class Said extends Error {}
/** our own words, or of somebody else's error only its number, or node's own word for a connection that failed */
export function errText(e: unknown): string {
  if (e instanceof Said) return e.message; const x = e as { code?: unknown; message?: unknown; cause?: { code?: unknown } } | undefined, net = String(x?.cause?.code ?? "");
  return `error ${Number.isSafeInteger(x?.code) ? x!.code : /(?:^|Error: )([45]\d\d)\b/.exec(String(x?.message ?? ""))?.[1] ?? (/^(E[A-Z]{3,12}|UND_ERR_[A-Z_]{3,24})$/.test(net) ? net : "without a number")}`;
}

const fmt = (v: unknown): string => {
  const s = typeof v === "bigint" ? v.toString() : typeof v === "string" ? v : JSON.stringify(v);
  return /[\s"=]/.test(s) ? JSON.stringify(s) : s;
};
/** `PFP EVENT k=v k=v` (values with spaces are JSON-quoted). Events: START, TICK, SKIP, POST, DRYRUN, LAND, FAIL, ALERT, STOP. */
export function pfp(event: string, fields: Record<string, unknown> = {}): string {
  return `PFP ${event}` + Object.entries(fields).filter(([, v]) => v !== undefined).map(([k, v]) => ` ${k}=${fmt(v)}`).join("");
}
