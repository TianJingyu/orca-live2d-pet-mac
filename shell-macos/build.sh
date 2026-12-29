#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SOURCES_DIR="$SCRIPT_DIR/Sources"
DEFAULT_BIN="$HOME/Library/Application Support/orca/plugin-data/live2d-pet/bin/orca-live2d-pet-macos"

BIN_PATH="${ORCA_LIVE2D_MACOS_BIN:-$DEFAULT_BIN}"
ARCH="native"
FORCE=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out)
      BIN_PATH="$2"
      shift 2
      ;;
    --arch)
      ARCH="$2"
      shift 2
      ;;
    --force)
      FORCE=1
      shift
      ;;
    *)
      echo "Unknown option: $1" >&2
      echo "Usage: build.sh [--out <path>] [--arch native|arm64|x86_64|universal] [--force]" >&2
      exit 1
      ;;
  esac
done

if [[ ! -d "$SOURCES_DIR" ]]; then
  echo "Sources directory not found: $SOURCES_DIR" >&2
  exit 1
fi

SWIFT_FILES=()
while IFS= read -r line; do
  [[ -n "$line" ]] && SWIFT_FILES+=("$line")
done < <(LC_ALL=C ls "$SOURCES_DIR"/*.swift | LC_ALL=C sort)

if [[ ${#SWIFT_FILES[@]} -eq 0 ]]; then
  echo "No Swift source files found in $SOURCES_DIR" >&2
  exit 1
fi

manifest=""
for f in "${SWIFT_FILES[@]}"; do
  base="$(basename "$f")"
  h="$(/usr/bin/shasum -a 256 "$f" | awk '{print $1}')"
  manifest+="${h}  ${base}"$'\n'
done
SOURCE_HASH="$(printf '%s' "$manifest" | /usr/bin/shasum -a 256 | awk '{print $1}')"
STAMP_PATH="${BIN_PATH}.sha256"

if [[ "$FORCE" -eq 0 && -x "$BIN_PATH" && -f "$STAMP_PATH" ]]; then
  CURRENT_STAMP="$(tr -d '[:space:]' < "$STAMP_PATH")"
  if [[ "$CURRENT_STAMP" == "$SOURCE_HASH" ]]; then
    echo "up-to-date ($SOURCE_HASH)"
    exit 0
  fi
fi

SWIFTC="/usr/bin/swiftc"
if [[ ! -x "$SWIFTC" ]]; then
  echo "swiftc not found at $SWIFTC" >&2
  exit 1
fi

mkdir -p "$(dirname "$BIN_PATH")"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/orca-live2d-macos-build.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

COMMON_FLAGS=(
  -swift-version 5
  -O
  -framework AppKit
  -framework WebKit
  -framework CoreGraphics
  -framework Foundation
)

echo "Building orca-live2d-pet-macos (arch=$ARCH, hash=${SOURCE_HASH:0:12})..."

case "$ARCH" in
  native)
    "$SWIFTC" "${COMMON_FLAGS[@]}" "${SWIFT_FILES[@]}" -o "$TMP_DIR/orca-live2d-pet-macos"
    ;;
  arm64)
    "$SWIFTC" "${COMMON_FLAGS[@]}" -target arm64-apple-macosx12.0 "${SWIFT_FILES[@]}" -o "$TMP_DIR/orca-live2d-pet-macos"
    ;;
  x86_64)
    "$SWIFTC" "${COMMON_FLAGS[@]}" -target x86_64-apple-macosx12.0 "${SWIFT_FILES[@]}" -o "$TMP_DIR/orca-live2d-pet-macos"
    ;;
  universal)
    "$SWIFTC" "${COMMON_FLAGS[@]}" -target arm64-apple-macosx12.0 "${SWIFT_FILES[@]}" -o "$TMP_DIR/bin-arm64"
    "$SWIFTC" "${COMMON_FLAGS[@]}" -target x86_64-apple-macosx12.0 "${SWIFT_FILES[@]}" -o "$TMP_DIR/bin-x86_64"
    /usr/bin/lipo -create -output "$TMP_DIR/orca-live2d-pet-macos" "$TMP_DIR/bin-arm64" "$TMP_DIR/bin-x86_64"
    ;;
  *)
    echo "Unsupported --arch value: $ARCH" >&2
    exit 1
    ;;
esac

if [[ -x /usr/bin/codesign ]]; then
  /usr/bin/codesign --force --sign - "$TMP_DIR/orca-live2d-pet-macos" >/dev/null 2>&1 || true
fi

chmod 755 "$TMP_DIR/orca-live2d-pet-macos"
TMP_OUT="${BIN_PATH}.tmp.$$"
cp "$TMP_DIR/orca-live2d-pet-macos" "$TMP_OUT"
chmod 755 "$TMP_OUT"
mv -f "$TMP_OUT" "$BIN_PATH"
printf '%s\n' "$SOURCE_HASH" > "${STAMP_PATH}.tmp.$$"
mv -f "${STAMP_PATH}.tmp.$$" "$STAMP_PATH"

echo "Built $BIN_PATH ($SOURCE_HASH)"
