#!/usr/bin/env bash
# Downloads the DC Sci-Fi LoRA for MiniMax H3 Image (310 MB) into ComfyUI's loras folder, under the
# name the "+ DC Sci-Fi LoRA" picture workflows load.
# Civitai may ask for an API key (Civitai > Account settings > API keys).
# Usage on the pod:  CIVITAI_TOKEN=your-key bash get-sci-fi-lora.sh [/workspace/models/loras]
set -euo pipefail
DEST="${1:-/workspace/models/loras}"
FILE="$DEST/dc-sci-fi-h3-image.safetensors"
URL="https://civitai.com/api/download/models/3526053"
mkdir -p "$DEST"

if [ -f "$FILE" ]; then
  echo "Already there: $FILE"
  exit 0
fi

auth=()
if [ -n "${CIVITAI_TOKEN:-}" ]; then auth=(-H "Authorization: Bearer $CIVITAI_TOKEN"); fi
curl -fL --retry 5 ${auth[@]+"${auth[@]}"} -o "$FILE.part" "$URL" || {
  rm -f "$FILE.part"
  echo "Download failed. If it says 401 or 403, set CIVITAI_TOKEN to your Civitai API key." >&2
  exit 1
}

# A sign-in page can come back in place of the file, so look for a safetensors header.
if [ "$(head -c 9 "$FILE.part" | tail -c 1)" != "{" ] || [ "$(wc -c < "$FILE.part")" -lt 100000000 ]; then
  rm -f "$FILE.part"
  echo "Civitai did not send the LoRA file. Set CIVITAI_TOKEN to your Civitai API key and try again." >&2
  exit 1
fi
mv "$FILE.part" "$FILE"
echo "Done: $FILE"
