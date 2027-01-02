#!/usr/bin/env bash
# Lets the studio upscale takes with FlashVSR: installs the FlashVSR+ nodes at a fixed version and
# downloads the two models (about 14 GB). Nodes, code and models are Apache 2.0.
# It changes nothing that is rendering, but the nodes only appear after ComfyUI restarts:
# run it once the queue is empty.
# Usage on the pod:  bash get-flashvsr.sh [/workspace/models] [/path/to/ComfyUI]
set -euo pipefail
MODELS="${1:-/workspace/models}"
COMFY="${2:-}"
COMMIT=ac60d1e3a5dc0a6a24c4057b672e22b588145cce
REPO=https://github.com/T8mars/Comfyui-Flashvsr-Plus-T8
HF=https://huggingface.co/ruchangyao/FlashVSR_plus/resolve/46b79520946ac67dec94d1566490690953c7debc
if [ -z "$COMFY" ]; then
  for d in /workspace/runpod-slim/ComfyUI /workspace/ComfyUI /ComfyUI /root/ComfyUI /opt/ComfyUI; do
    if [ -f "$d/folder_paths.py" ]; then COMFY="$d" && break; fi
  done
fi
[ -d "$COMFY/custom_nodes" ] || { echo "ComfyUI not found. Give its folder as the second word." >&2; exit 1; }
PY=python3
for p in "$COMFY"/.venv*/bin/python "$COMFY"/venv/bin/python; do if [ -x "$p" ]; then PY="$p" && break; fi; done
echo "ComfyUI: $COMFY   Python: $PY"

need=$((15 * 1024 * 1024))
free=$(df -Pk "$MODELS" | awk 'NR==2 {print $4}')
[ "$free" -gt "$need" ] || { echo "Less than 15 GB free in $MODELS." >&2; exit 1; }

NODE="$COMFY/custom_nodes/Comfyui-Flashvsr-Plus-T8"
[ -d "$NODE/.git" ] || git clone -q "$REPO" "$NODE"
git -C "$NODE" cat-file -e "$COMMIT" 2>/dev/null || git -C "$NODE" fetch -q origin "$COMMIT"
git -C "$NODE" checkout -q "$COMMIT"

# torch, numpy and opencv stay as they are: only what is missing is installed.
before=$("$PY" -c 'import torch; print(torch.__version__)')
for m in einops:einops imageio:imageio imageio_ffmpeg:imageio-ffmpeg cv2:opencv-python-headless safetensors:safetensors tqdm:tqdm huggingface_hub:huggingface_hub requests:requests; do
  "$PY" -c "import ${m%%:*}" 2>/dev/null || "$PY" -m pip install -q --no-deps "${m##*:}"
done
"$PY" -c 'import triton' 2>/dev/null || "$PY" -m pip install -q --no-deps triton
after=$("$PY" -c 'import torch; print(torch.__version__)')
[ "$before" = "$after" ] || { echo "PyTorch changed from $before to $after. Stop and check." >&2; exit 1; }
"$PY" -c 'import triton,sys; v=tuple(int(x) for x in triton.__version__.split(".")[:2]); print("Triton", triton.__version__); sys.exit(v<(3,3))' \
  || { echo "The RTX 5090 needs Triton 3.3 or newer." >&2; exit 1; }

DEST="$MODELS/flashvsr_plus"
get() { # path  sha256
  local file="$DEST/$1"
  mkdir -p "$(dirname "$file")"
  if [ -f "$file" ] && echo "$2  $file" | sha256sum -c --status; then echo "Already there: $1"; return; fi
  echo "Downloading $1"
  curl -fL --retry 5 -C - -o "$file.part" "$HF/$1"
  echo "$2  $file.part" | sha256sum -c --status || { echo "Wrong checksum: $file.part" >&2; exit 1; }
  mv "$file.part" "$file"
}
get TCDecoder.ckpt e224bdcf2f52745cbf4d393ff5374c2ba09e90285d5d19062d2bf63b915b6161
get turbo/lq_proj_in.safetensors e77b378ae12342eefbb58f924256f362a151b93ce73dd32808fcdaca9c051496
get turbo/dit.safetensors 7862b92178176fa3aebc34c6c071daca6b56ab1dddb8e7ff9a01c47f5226ec8b
get base/lq_proj_in.safetensors a1fe997f19060171db8dd4d58c30debc78ddfcc357b63481798792a38a356d8d
get base/dit.safetensors 58d64c1f1b3a559bafb69bb014f3ab2745e800c89435afdc154966eb96bc7459
if [ ! -e "$COMFY/models/flashvsr_plus" ]; then ln -s "$(realpath "$DEST")" "$COMFY/models/flashvsr_plus"; fi
echo "Done. Restart ComfyUI, then press Check on the pod in the studio."
