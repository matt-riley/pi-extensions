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

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

# Return non-zero unless the file's sha256 is the pinned one.
verify() {
  local actual
  actual=$(sha256_of "$1")
  if [ "$actual" != "$SHA256" ]; then
    echo "tlc: $1 has sha256 $actual, expected $SHA256" >&2
    return 1
  fi
}

if [ ! -f "$jar" ]; then
  mkdir -p "$(dirname "$jar")"
  curl -fsSL --retry 3 -o "$jar.part" "$URL"
  # A bad download is removed, never moved into the cache.
  verify "$jar.part" || { rm -f "$jar.part"; exit 1; }
  mv "$jar.part" "$jar"
else
  verify "$jar"
fi

meta=$(mktemp -d)
trap 'rm -rf "$meta"' EXIT

shopt -s nullglob
checked=0
failed=0
for dir in "$root"/specs/*/; do
  specs=("$dir"*.tla)
  if [ "${#specs[@]}" -ne 1 ]; then
    echo "tlc: ${dir#"$root"/} must hold exactly one .tla file, found ${#specs[@]}" >&2
    exit 1
  fi
  spec=${specs[0]}
  configs=("$dir"*.cfg)
  if [ "${#configs[@]}" -eq 0 ]; then
    echo "tlc: ${dir#"$root"/} has no .cfg file" >&2
    exit 1
  fi
  for cfg in "${configs[@]}"; do
    name=${cfg#"$root"/}
    status=0
    (cd "$dir" && java -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers auto \
      -metadir "$meta/$(basename "$dir")-$(basename "$cfg" .cfg)" -config "$(basename "$cfg")" "$(basename "$spec")") \
      >"$meta/out" 2>&1 || status=$?
    checked=$((checked + 1))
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

if [ "$checked" -eq 0 ]; then
  echo "tlc: no specs found under specs/*/" >&2
  exit 1
fi
exit "$failed"
