#!/usr/bin/env bash
# Downloads the two LoRAs an action shot workflow uses into ComfyUI's loras folder and checks them.
# Usage on the pod:  bash get-action-loras.sh [/workspace/models/loras]
set -euo pipefail
DEST="${1:-/workspace/models/loras}"
mkdir -p "$DEST"

get() { # sha256  url
  local file="$DEST/${2##*/}"
  if [ -f "$file" ] && echo "$1  $file" | sha256sum -c --status; then
    echo "Already there: ${file##*/}"
    return
  fi
  echo "Downloading ${file##*/}"
  curl -fL --retry 5 -C - -o "$file.part" "$2"
  echo "$1  $file.part" | sha256sum -c --status || { echo "Wrong checksum: $file.part" >&2; exit 1; }
  mv "$file.part" "$file"
}

get 5b3edb09e9d6029439badf9bc9db4ba4a355ae679b0810888de82c4793c0bac8 \
  https://huggingface.co/Zakyrie/minimax-h3-bunny-combat-base/resolve/main/H3_Combat_V2.safetensors
get 425d1c1c105effdb04c360a235710d36e6cf0680b51d40c132d48f8ad422ef72 \
  https://huggingface.co/lightx2v/Minimax-H3-Turbo-Fusion/resolve/main/pruned/minimax_h3_ref2v_turbo_fusion_8step_v1.0_lite_r32_pruned_comfyui.safetensors

echo "Done. Both files are in $DEST."
