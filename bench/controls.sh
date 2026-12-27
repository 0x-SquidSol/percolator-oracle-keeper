#!/bin/bash
# bench/controls.sh [--write]: is the bench able to see a bad keeper? Two keepers of which we know how they do, in the crowds of `short`. See bench/README.md, "Controls"
#   asleep    asks its node for the slot and sends nothing: every crowd has to fail, and not because of its silence
#   e8472461  the saver of the head before (26 December) with the clients of c47: each crowd has to come out as in controls/e8472461.txt
set -e; here="$(cd "$(dirname "$0")" && pwd)"; root="$here/.."; old=e84724617de2ad2e85595fac2f6597a784215e76; d="$here/.out/e8472461"; bad=0; jobs="${JOBS:-2}"
git -C "$root" cat-file -e "$old^{commit}" 2>/dev/null || git -C "$root" fetch -q --depth 1 origin "$old"
rm -rf "$d"; mkdir -p "$d"; git -C "$root" archive "$old" src | tar x -C "$d"; patch -s -p1 -d "$d" < "$here/controls/e8472461.patch"
rows() { grep -E '^(ok  |FAIL) ' | sed -E 's/ +\|.*//' | sort -k2; }
for k in asleep e8472461; do
  if [ $k = asleep ]; then BENCH_LABEL=asleep "$here/run.sh" --which launch --asleep yes --jobs "$jobs" short > "$here/.out/$k.txt" || true; else BENCH_LABEL=$k "$here/run.sh" --keeper "$d" --which launch --jobs "$jobs" short > "$here/.out/$k.txt" || true; fi
  echo "== $k: $(grep -E 'of [0-9]+ pass' "$here/.out/$k.txt" | sed 's/ pass.*/ pass/')"; rows < "$here/.out/$k.txt" > "$here/.out/$k.rows"; [ "$1" = --write ] && cp "$here/.out/$k.rows" "$here/controls/$k.txt"
  diff "$here/controls/$k.txt" "$here/.out/$k.rows" || { echo "$k: not as in controls/$k.txt"; bad=1; }
done
grep -q '^ok ' "$here/.out/asleep.rows" && { echo "a keeper that does nothing passes: the bench is blind"; bad=1; }; [ "$(grep -c '^FAIL' "$here/.out/asleep.rows")" = 20 ] || bad=1; exit $bad
