#!/bin/bash
# bench/run.sh [--keeper CHECKOUT] [short|long|table|cases|search|spec|check] [options]    see bench/README.md
set -e; here="$(cd "$(dirname "$0")" && pwd)"; keeper="$here/.."; if [ "$1" = "--keeper" ]; then keeper="$(cd "$2" && pwd)"; shift 2; fi; . "$here/env.sh"
# the last commit that changed the keeper, so that a commit to the bench does not give it another name
sha="$(git -C "$keeper" log -1 --format=%H -- src 2>/dev/null | cut -c1-8)"; sha="${sha:-unknown}"; [ -n "$(git -C "$keeper" status --porcelain --untracked-files=no -- src 2>/dev/null)" ] && sha="$sha-changed"
export BENCH_LABEL="${BENCH_LABEL:-$sha}" BENCH_ROOT="$here"; { [ -f "$keeper/src/lean/rewrite/launch.ts" ] || [ -f "$keeper/src/lean/saver/saver.ts" ]; } && export BENCH_LAUNCH=1
mkdir -p "$here/.out"; f="$here/.out/bench-$sha.mjs"; node "$here/bundle.mjs" "$here/src/main.ts" "$here/.out/new-$$.mjs" "$keeper"; mv "$here/.out/new-$$.mjs" "$f"; exec node "$f" "$@"
