// bundle.mjs: one file out of the bench and the keeper under test. usage: node bench/bundle.mjs ENTRY OUT [KEEPER_CHECKOUT]
import { createRequire } from "node:module"; import path from "node:path"; import fs from "node:fs";
const here = import.meta.dirname, root = path.join(here, ".."), req = createRequire(fs.realpathSync(path.join(root, "node_modules/tsx/package.json"))), esbuild = req("esbuild");
const [entry, out, keeper = root] = process.argv.slice(2), kdir = path.resolve(keeper, "src/lean/rewrite");
if (!fs.existsSync(kdir)) { console.error(`no ${kdir}`); process.exit(2); }
await esbuild.build({ entryPoints: [entry], outfile: out, bundle: true, platform: "node", format: "esm", target: "node22", sourcemap: "inline", logLevel: "error", external: ["litesvm"], nodePaths: [path.join(root, "node_modules")],
  banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
  plugins: [{ name: "bench", setup(b) {
    // the curve in JavaScript is half of the time of a run: node's own (or none at all) instead. See fastkeys.ts
    b.onResolve({ filter: /^@noble\/curves\/ed25519$/ }, (a) => (a.importer.includes("bench/src") ? undefined : { path: path.join(here, "src/fastkeys.ts") }));
    b.onResolve({ filter: /^base-x$/ }, () => ({ path: path.join(here, "src/fastbase.cjs") }));
    b.onResolve({ filter: /^@saver\// }, (a) => { const f = path.join(kdir, "../saver", a.path.slice(7)); return fs.existsSync(f) ? { path: f } : { path: path.join(here, "src/none.ts") }; });
    b.onResolve({ filter: /^@under\// }, (a) => { const f = path.join(kdir, a.path.slice(7)); return fs.existsSync(f) ? { path: f } : { path: path.join(here, "src/none.ts") }; });
  } }] });
