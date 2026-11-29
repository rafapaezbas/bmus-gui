#!/usr/bin/env bash
# Lays out the built apps the way pear-runtime-updater reads them:
#   by-arch/<platform>-<arch>/app/bmus.app
#   package.json            (its version decides whether clients update)
set -euo pipefail

ARTIFACTS_DIR="${1:-out/artifacts}"
OUTPUT_DIR="${2:-out/bmus-gui-stage}"
PACKAGE_JSON_PATH="${PACKAGE_JSON_PATH:-package.json}"

rm -rf "$OUTPUT_DIR"
mkdir -p "$OUTPUT_DIR/by-arch"

count=0
while IFS= read -r zip; do
  name="$(basename "$zip" .zip)" # e.g. bmus-gui-darwin-arm64
  case "$name" in
  bmus-gui-darwin-arm64) arch="darwin-arm64" ;;
  bmus-gui-darwin-x64) arch="darwin-x64" ;;
  *)
    echo "Unknown artifact: $name, skipping" >&2
    continue
    ;;
  esac

  target="$OUTPUT_DIR/by-arch/$arch/app"
  mkdir -p "$target"
  # The zip holds bmus.app itself (ditto --keepParent)
  ditto -x -k "$zip" "$target"
  if [ ! -d "$target/bmus.app" ]; then
    echo "$zip does not contain bmus.app" >&2
    exit 1
  fi
  count=$((count + 1))
done < <(find "$ARTIFACTS_DIR" -type f -name 'bmus-gui-*.zip' | sort)

if [ "$count" -eq 0 ]; then
  echo "No bmus-gui artifacts found in $ARTIFACTS_DIR" >&2
  exit 1
fi

cp "$PACKAGE_JSON_PATH" "$OUTPUT_DIR/package.json"
echo "wrote $count app(s) to $OUTPUT_DIR"
