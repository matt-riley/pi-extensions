#!/usr/bin/env bash
# Model-check every TLA+ spec under specs/ with TLC. Dev and CI only: needs
# Java 11 or later on PATH; nothing here is part of any extension.
#
# Each specs/<name>/ folder holds one .tla file and its .cfg files. A config
# whose name ends in SeededBug.cfg is a negative check: it must find an
# invariant violation (TLC exit 12), or the check itself is broken.
set -euo pipefail

VERSION=1.7.4
SHA256=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88
URL="https://github.com/tlaplus/tlaplus/releases/download/v$VERSION/tla2tools.jar"

root=$(cd "$(dirname "$0")/.." && pwd)
jar=${TLA2TOOLS_JAR:-"$root/.cache/tla2tools/tla2tools-$VERSION.jar"}

if ! command -v java >/dev/null 2>&1; then
  echo "tlc: java is not on PATH (try: mise exec java@temurin-21 -- npm run tlc)" >&2
  exit 1
fi

if [ ! -f "$jar" ]; then
  mkdir -p "$(dirname "$jar")"
  curl -fsSL --retry 3 -o "$jar.part" "$URL"
  mv "$jar.part" "$jar"
fi

if command -v sha256sum >/dev/null 2>&1; then
  actual=$(sha256sum "$jar" | cut -d' ' -f1)
else
  actual=$(shasum -a 256 "$jar" | cut -d' ' -f1)
fi
if [ "$actual" != "$SHA256" ]; then
  echo "tlc: $jar has sha256 $actual, expected $SHA256" >&2
  exit 1
fi

meta=$(mktemp -d)
trap 'rm -rf "$meta"' EXIT

failed=0
for dir in "$root"/specs/*/; do
  spec=$(find "$dir" -maxdepth 1 -name '*.tla' | head -n 1)
  [ -n "$spec" ] || continue
  for cfg in "$dir"*.cfg; do
    name=${cfg#"$root"/}
    status=0
    (cd "$dir" && java -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers auto \
      -metadir "$meta/$(basename "$cfg" .cfg)" -config "$(basename "$cfg")" "$(basename "$spec")") \
      >"$meta/out" 2>&1 || status=$?
    case "$cfg" in
      *SeededBug.cfg)
        if [ "$status" -eq 12 ]; then
          echo "ok   $name: the seeded bug is caught ($(grep -m1 'is violated' "$meta/out"))"
        else
          cat "$meta/out"
          echo "FAIL $name: expected an invariant violation (exit 12), got exit $status" >&2
          failed=1
        fi
        ;;
      *)
        if [ "$status" -eq 0 ]; then
          echo "ok   $name: $(grep -E '^[0-9]+ states generated' "$meta/out" | tail -n 1)"
        else
          cat "$meta/out"
          echo "FAIL $name: TLC exit $status" >&2
          failed=1
        fi
        ;;
    esac
  done
done
exit "$failed"
