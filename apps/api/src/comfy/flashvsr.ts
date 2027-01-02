import { flashScale, type FlashMethod } from '@studio/shared';
import type { ComfyGraph } from './graph.js';
import type { ObjectInfo } from './h3.js';

const LOADER_CLASS = 'FlashVSRPlusModelLoader';
const OPTIONS_CLASS = 'FlashVSRPlusOptions';
const UPSCALE_CLASS = 'FlashVSRPlusUpscaleVideo';
/** What pod/get-flashvsr.sh adds to a pod. */
export const FLASH_CLASSES = [LOADER_CLASS, OPTIONS_CLASS, UPSCALE_CLASS];
/** The node that saves the finished clip. */
export const FLASH_OUTPUT = 'studio_flash_save';

/** Can this pod upscale with FlashVSR? Its nodes don't list the model files they find. */
export const canFlash = (info: ObjectInfo) => FLASH_CLASSES.every((c) => !!info[c]);

/** Which weights to load, and how many frames share one moment of the model's memory. */
const SETTINGS: Record<FlashMethod, { mode: string; temporal_compression: number }> = {
  flash: { mode: 'turbo', temporal_compression: 4 },
  flash_best: { mode: 'base', temporal_compression: 4 },
  flash_action: { mode: 'base', temporal_compression: 2 },
};

/** Draws a finished clip bigger from its video alone. Its frames, speed and sound stay. */
export function flashGraph(o: {
  method: FlashMethod;
  /** The clip's name on the pod. */
  video: string;
  /** The clip's own size. */
  from: { width: number; height: number };
  seed: number;
}): ComfyGraph {
  const { mode, temporal_compression } = SETTINGS[o.method];
  const node = (class_type: string, title: string, inputs: Record<string, unknown>) => ({
    ...{ class_type, inputs, _meta: { title } },
  });
  return {
    studio_flash_take: node('LoadVideo', 'Load the take', { file: o.video }),
    studio_flash_model: node(LOADER_CLASS, 'Load FlashVSR', {
      ...{ mode, precision: 'bf16', decoder: 'tiny', model_directory: '' },
      // The slower fallbacks can't hold a 1440p picture, so a pod without Triton says so.
      attention: 'triton_block_sparse',
      ...{ auto_download: false, keep_loaded: false },
    }),
    studio_flash_options: node(OPTIONS_CLASS, 'FlashVSR settings', {
      ...{ temporal_compression, temporal_merge: 'gaussian', temporal_gaussian_sigma: 1 },
      // About five seconds at a time, so long clips don't fill the memory.
      decode_every: 28,
      ...{ cache_offload_mode: 'auto', offload_original_cache: false },
      ...{ tiny_decoder_mode: 'auto', tiny_decoder_channels_last: true },
      // Keeps the take's own colours, so its shot still matches the ones beside it.
      ...{ color_correction: true, color_correction_levels: 5, color_correction_chunk_size: 16 },
      ffn_chunk_tokens: 8192,
      ...{ vae_tiled: true, vae_tile_height: 30, vae_tile_width: 52, vae_overlap: 15 },
      video_preset: 'medium',
    }),
    studio_flash: node(UPSCALE_CLASS, 'Upscale the take', {
      model: ['studio_flash_model', 0],
      video: ['studio_flash_take', 0],
      options: ['studio_flash_options', 0],
      ...{ scale: flashScale(o.from), width: 0, height: 0, seed: o.seed, max_frames: 0 },
      filename_prefix: 'studio/flashvsr',
    }),
    [FLASH_OUTPUT]: node('SaveVideo', 'Save the clip', {
      video: ['studio_flash', 0],
      ...{ filename_prefix: 'studio/upscale', format: 'auto', codec: 'auto' },
    }),
  };
}
