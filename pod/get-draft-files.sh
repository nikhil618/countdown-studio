#!/usr/bin/env bash
# Downloads what drafts and upscaling need into ComfyUI's models folder and checks it:
# the 8-step speed LoRA (drafts) and the H3 upscale model, about 690 MB.
# Usage on the pod:  bash get-draft-files.sh [/workspace/models]
set -euo pipefail
MODELS="${1:-/workspace/models}"

get() { # folder  sha256  url
  local file="$MODELS/$1/${3##*/}"
  mkdir -p "$MODELS/$1"
  if [ -f "$file" ] && echo "$2  $file" | sha256sum -c --status; then
    echo "Already there: ${file##*/}"
    return
  fi
  echo "Downloading ${file##*/}"
  curl -fL --retry 5 -C - -o "$file.part" "$3"
  echo "$2  $file.part" | sha256sum -c --status || { echo "Wrong checksum: $file.part" >&2; exit 1; }
  mv "$file.part" "$file"
}

get loras 425d1c1c105effdb04c360a235710d36e6cf0680b51d40c132d48f8ad422ef72 \
  https://huggingface.co/lightx2v/Minimax-H3-Turbo-Fusion/resolve/main/pruned/minimax_h3_ref2v_turbo_fusion_8step_v1.0_lite_r32_pruned_comfyui.safetensors
get latent_upscale_models 4f57821f5837f32f7142b67d815606dbd7550f194e5c769f7d6c3f83b146a5e6 \
  https://huggingface.co/Comfy-Org/MiniMax-H3/resolve/main/latent_upscale_models/minimax_h3_latent_upscaler_3d_v1_bf16.safetensors

echo "Done. Restart ComfyUI, then press Check on the pod in the studio."
