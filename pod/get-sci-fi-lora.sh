#!/usr/bin/env bash
# Downloads the DC Sci-Fi LoRA for MiniMax H3 Image (310 MB) into ComfyUI's loras folder, under the
# name the "+ DC Sci-Fi LoRA" picture workflows load, and checks it.
# Civitai needs an API key for the download (Civitai > Account settings > API keys).
# Usage on the pod:  CIVITAI_TOKEN=your-key bash get-sci-fi-lora.sh [/workspace/models/loras]
set -euo pipefail
DEST="${1:-/workspace/models/loras}"
FILE="$DEST/dc-sci-fi-h3-image.safetensors"
URL="https://civitai.com/api/download/models/3526053?fileId=3445749"
SHA=ebd054e9c10f432f984161e408b20ca7d606626bd9047ee46813ed3347f07d5e
mkdir -p "$DEST"

if [ -f "$FILE" ] && echo "$SHA  $FILE" | sha256sum -c --status; then
  echo "Already there: $FILE"
  exit 0
fi
if [ -z "${CIVITAI_TOKEN:-}" ]; then
  echo "Set CIVITAI_TOKEN to your Civitai API key first (Civitai > Account settings > API keys)." >&2
  exit 1
fi

curl -fL --retry 5 -H "Authorization: Bearer $CIVITAI_TOKEN" -o "$FILE.part" "$URL"
echo "$SHA  $FILE.part" | sha256sum -c --status || {
  echo "Wrong checksum: $FILE.part" >&2
  exit 1
}
mv "$FILE.part" "$FILE"
echo "Done: $FILE"
