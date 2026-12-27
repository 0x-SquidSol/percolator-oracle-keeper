/** docs/lean-keeper-fields.md names every field of every class here, docs/lean-saver.md those of ../saver, and nothing else: what the keeper remembers can not grow without being written down (council round 4, F6). */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import ts from "typescript";

for (const [where, page, least] of [[".", "lean-keeper-fields.md", 80], ["../saver", "lean-saver.md", 25]] as const) test(`${page}: the table of what is remembered has every field, once`, () => {
  const dir = path.join(import.meta.dirname, where), doc = fs.readFileSync(path.join(import.meta.dirname, "../../../docs", page), "utf8");
  const code: string[] = []; for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".ts") && !x.endsWith(".test.ts"))) ts.createSourceFile(f, fs.readFileSync(path.join(dir, f), "utf8"), ts.ScriptTarget.Latest, true).forEachChild((n) => {
    if (ts.isVariableStatement(n)) assert.ok(n.declarationList.flags & ts.NodeFlags.Const, `${f}: a variable outside of a class: ${n.getText().slice(0, 80)}`);
    if (ts.isClassDeclaration(n)) for (const m of n.members) if (ts.isPropertyDeclaration(m) && !(m.initializer && ts.isArrowFunction(m.initializer))) code.push(`${n.name!.text}.${m.name.getText()}`); // (what the constructor is given never changes)
  });
  const named = [...doc.matchAll(/`([A-Z]\w+\.\w+)`/g)].map((x) => x[1]); assert.ok(code.length >= least); assert.deepEqual(code.filter((x) => !named.includes(x)), [], "not in the table"); assert.deepEqual(named.filter((x) => !code.includes(x)), [], "no such field"); assert.deepEqual(named.filter((x, i) => named.indexOf(x) !== i), [], "twice");
});
