"""Countdown Studio nodes for continued shots, for ComfyUI with MiniMax H3.

Copy this folder into ComfyUI/custom_nodes on the pod and restart ComfyUI. The studio adds the
nodes to a shot's workflow by itself; nothing has to be wired by hand.

CountdownSaveTake  saves a take's latent (picture and sound) so other shots can join onto it.
CountdownHoldEnds  starts a clip on the end of one take, ends it on the start of another, or both.

H3's picture latent has one step per 1, 4, 4, 4, 4 frames, and a clip is always 17n + 5 frames.
A held run is 22 frames, 7 steps, and has to begin where that cycle begins, both in the take it
comes from and in the clip it goes to. Its steps then mean the same frames in both.
"""

import os

import comfy.nested_tensor
import folder_paths
import torch
from safetensors.torch import load_file, save_file

CYCLE = (1, 4, 4, 4, 4)
CYCLE_FRAMES = sum(CYCLE)
HOLD_FRAMES = 22
HOLD_STEPS = 7
VIDEO_CHANNELS = 24
# Sound steps (40 a second) per frame of picture (24 a second).
SOUND_PER_FRAME = 40 / 24


def frames_in(steps):
    """Frames covered by this many latent steps."""
    return steps // 5 * CYCLE_FRAMES + sum(CYCLE[: steps % 5])


def sound_at(frame):
    """The sound step that plays as this frame starts."""
    return round(frame * SOUND_PER_FRAME)


def cycle_steps(frames, name):
    """Latent steps for a whole number of 17-frame cycles."""
    if frames < 0 or frames % CYCLE_FRAMES:
        raise ValueError(f"{name} must be a multiple of {CYCLE_FRAMES} frames, not {frames}")
    return frames // CYCLE_FRAMES * 5


def streams(latent):
    """The picture [B, 24, T, H, W] and sound [B, C, 2, T] of an H3 latent."""
    samples = latent["samples"]
    parts = list(samples.unbind()) if getattr(samples, "is_nested", False) else []
    if len(parts) != 2 or parts[0].ndim != 5 or parts[0].shape[1] != VIDEO_CHANNELS:
        raise ValueError("Countdown Studio: this is not a MiniMax H3 picture and sound latent")
    return parts


def load_take(name):
    tensors = load_file(folder_paths.get_annotated_filepath(name), device="cpu")
    if "video" not in tensors or "audio" not in tensors:
        raise ValueError(f"Countdown Studio: {name} is not a take saved by Save Take Data")
    return tensors["video"], tensors["audio"]


def fits(take, clip, what):
    if take.shape[1:2] + take.shape[3:] != clip.shape[1:2] + clip.shape[3:]:
        raise ValueError(
            f"Countdown Studio: the {what} take is {take.shape[-1] * 16}x{take.shape[-2] * 16}, "
            f"this clip is {clip.shape[-1] * 16}x{clip.shape[-2] * 16}. Render both at one size."
        )


class CountdownSaveTake:
    CATEGORY = "Countdown Studio"
    DESCRIPTION = "Saves a take's latent, so another shot can carry on from it or lead into it."
    RETURN_TYPES = ("LATENT",)
    FUNCTION = "save"
    OUTPUT_NODE = True

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "latent": ("LATENT",),
                "filename_prefix": ("STRING", {"default": "studio/take"}),
            }
        }

    def save(self, latent, filename_prefix):
        video, audio = streams(latent)
        folder, filename, counter, subfolder, _ = folder_paths.get_save_image_path(
            filename_prefix, folder_paths.get_output_directory()
        )
        name = f"{filename}_{counter:05}_.safetensors"
        save_file(
            {
                "video": video[:1].detach().cpu().contiguous().clone(),
                "audio": audio[:1].detach().cpu().contiguous().clone(),
            },
            os.path.join(folder, name),
            metadata={"format": "countdown-take-1", "frames": str(frames_in(video.shape[2]))},
        )
        return {
            "ui": {"latents": [{"filename": name, "subfolder": subfolder, "type": "output"}]},
            "result": (latent,),
        }


class CountdownHoldEnds:
    CATEGORY = "Countdown Studio"
    DESCRIPTION = (
        "Goes between the H3 latent and the sampler. Writes 22 frames of another take into the "
        "clip's start, its end or both, and locks them so the sampler builds the rest onto them."
    )
    RETURN_TYPES = ("LATENT",)
    FUNCTION = "hold"

    @classmethod
    def INPUT_TYPES(cls):
        frames = {"default": 0, "min": 0, "max": 3400}
        return {
            "required": {"latent": ("LATENT",)},
            "optional": {
                "start_take": (
                    "STRING",
                    {"default": "", "tooltip": "Take to carry on from, in ComfyUI's input folder."},
                ),
                "start_drop": (
                    "INT",
                    {**frames, "step": 17, "tooltip": "Frames left off that take's end first."},
                ),
                "start_sound": (
                    "INT",
                    {**frames, "tooltip": "Frames of its sound that run on past the held picture."},
                ),
                "sound_release": (
                    "INT",
                    {
                        "default": 12,
                        "min": 0,
                        "max": 200,
                        "tooltip": "Sound steps over which that sound is let go.",
                    },
                ),
                "end_take": (
                    "STRING",
                    {"default": "", "tooltip": "Take to lead into, in ComfyUI's input folder."},
                ),
                "end_skip": (
                    "INT",
                    {**frames, "step": 17, "tooltip": "Frames left off that take's start first."},
                ),
            },
        }

    @classmethod
    def VALIDATE_INPUTS(cls, start_take="", end_take=""):
        for name in (start_take, end_take):
            if name and not folder_paths.exists_annotated_filepath(name):
                return f"The take {name} is not in the input folder"
        return True

    def hold(
        self,
        latent,
        start_take="",
        start_drop=0,
        start_sound=0,
        sound_release=12,
        end_take="",
        end_skip=0,
    ):
        video, audio = (t.clone() for t in streams(latent))
        steps, sounds = video.shape[2], audio.shape[-1]
        if steps % 5 != 2:
            raise ValueError("Countdown Studio: a held clip must be 17n + 5 frames long")
        held = HOLD_STEPS * (bool(start_take) + bool(end_take))
        if steps - held < HOLD_STEPS:
            raise ValueError("Countdown Studio: the clip is too short for the frames it holds")
        video_mask, audio_mask = torch.ones(video.shape), torch.ones(audio.shape)
        free_from = 0

        if start_take:
            take, sound = load_take(start_take)
            fits(take, video, "earlier")
            first = take.shape[2] - cycle_steps(start_drop, "start_drop") - HOLD_STEPS
            if first < 0 or first % 5:
                raise ValueError("Countdown Studio: the earlier take is too short to carry on from")
            video[:, :, :HOLD_STEPS] = take[:, :, first : first + HOLD_STEPS].to(video)
            video_mask[:, :, :HOLD_STEPS] = 0
            # The sound runs on a little past the picture, so the join falls inside one recording.
            begin = sound_at(frames_in(first))
            free_from = min(sound_at(HOLD_FRAMES + start_sound), sound.shape[-1] - begin)
            audio[..., :free_from] = sound[..., begin : begin + free_from].to(audio)
            audio_mask[..., :free_from] = 0
            release = max(0, min(sound_release, free_from - sound_at(HOLD_FRAMES)))
            ramp = torch.arange(1, release + 1) / (release + 1)
            audio_mask[..., free_from - release : free_from] = ramp

        if end_take:
            take, sound = load_take(end_take)
            fits(take, video, "later")
            first = cycle_steps(end_skip, "end_skip")
            if first + HOLD_STEPS > take.shape[2]:
                raise ValueError("Countdown Studio: the later take is too short to lead into")
            video[:, :, -HOLD_STEPS:] = take[:, :, first : first + HOLD_STEPS].to(video)
            video_mask[:, :, -HOLD_STEPS:] = 0
            at, begin = sound_at(frames_in(steps - HOLD_STEPS)), sound_at(end_skip)
            count = min(sounds - at, sound.shape[-1] - begin)
            if at < free_from:
                raise ValueError("Countdown Studio: the clip is too short for the sound it holds")
            audio[..., at : at + count] = sound[..., begin : begin + count].to(audio)
            audio_mask[..., at : at + count] = 0

        out = dict(latent)
        out["samples"] = comfy.nested_tensor.NestedTensor((video, audio))
        out["noise_mask"] = comfy.nested_tensor.NestedTensor((video_mask, audio_mask))
        return (out,)


NODE_CLASS_MAPPINGS = {
    "CountdownSaveTake": CountdownSaveTake,
    "CountdownHoldEnds": CountdownHoldEnds,
}
NODE_DISPLAY_NAME_MAPPINGS = {
    "CountdownSaveTake": "Save Take Data (Countdown Studio)",
    "CountdownHoldEnds": "Hold Ends (Countdown Studio)",
}
