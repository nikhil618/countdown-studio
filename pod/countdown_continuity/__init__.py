"""Countdown Studio nodes for continued shots, for ComfyUI with MiniMax H3.

Copy this folder into ComfyUI/custom_nodes on the pod and restart ComfyUI. The studio adds the
nodes to a shot's workflow by itself; nothing has to be wired by hand.

CountdownSaveTake  saves a take's latent (picture and sound) so other shots can join onto it.
CountdownHoldEnds  starts a clip on the end of one take, ends it on the start of another, or both.
CountdownReadClip  makes that latent from a finished video, for takes that have none saved.
CountdownHoldLook  pulls a finished clip's color and texture back toward an earlier take.
CountdownRedoPart  makes only some of a take's frames again and keeps the rest, with its sound.
CountdownLoadTake  loads a saved take, so ComfyUI's H3 upscale model can make it bigger.
CountdownRefineTake  hands the bigger take to the sampler for its last steps, with the sound held.

H3's picture latent has one step per 1, 4, 4, 4, 4 frames, and a clip is always 17n + 5 frames.
A held run is 22 frames, 7 steps, and has to begin where that cycle begins, both in the take it
comes from and in the clip it goes to. Its steps then mean the same frames in both.
"""

import os

import comfy.nested_tensor
import folder_paths
import torch
from safetensors.torch import load_file, save_file

from .look import hold_look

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


def step_of(frame):
    """The latent step that holds this frame."""
    return frame // CYCLE_FRAMES * 5 + (frame % CYCLE_FRAMES + 3) // 4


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


def pick(name, latent):
    """A take given as a saved file or as a latent."""
    if latent is not None:
        return streams(latent)
    return load_take(name) if name else None


def missing(*names):
    for name in names:
        if name and not folder_paths.exists_annotated_filepath(name):
            return f"{name} is not in the input folder"
    return True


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
                "start_latent": ("LATENT", {"tooltip": "In place of start_take."}),
                "end_latent": ("LATENT", {"tooltip": "In place of end_take."}),
            },
        }

    @classmethod
    def VALIDATE_INPUTS(cls, start_take="", end_take=""):
        return missing(start_take, end_take)

    def hold(
        self,
        latent,
        start_take="",
        start_drop=0,
        start_sound=0,
        sound_release=12,
        end_take="",
        end_skip=0,
        start_latent=None,
        end_latent=None,
    ):
        start, end = pick(start_take, start_latent), pick(end_take, end_latent)
        video, audio = (t.clone() for t in streams(latent))
        steps, sounds = video.shape[2], audio.shape[-1]
        if steps % 5 != 2:
            raise ValueError("Countdown Studio: a held clip must be 17n + 5 frames long")
        held = HOLD_STEPS * (bool(start) + bool(end))
        if steps - held < HOLD_STEPS:
            raise ValueError("Countdown Studio: the clip is too short for the frames it holds")
        video_mask, audio_mask = torch.ones(video.shape), torch.ones(audio.shape)
        free_from = 0

        if start:
            take, sound = start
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

        if end:
            take, sound = end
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


def resample(wave, rate, to):
    if rate == to:
        return wave
    try:
        from comfy.audio import resample as change
    except ImportError:  # Older ComfyUI.
        from torchaudio.functional import resample as change
    return change(wave, rate, to)


class CountdownReadClip:
    CATEGORY = "Countdown Studio"
    DESCRIPTION = (
        "Makes an H3 latent from part of a finished 24 fps video, so a take without saved data can "
        "be joined too. A little softer than the data itself."
    )
    RETURN_TYPES = ("LATENT",)
    FUNCTION = "read"

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "clip": ("STRING", {"default": "", "tooltip": "A video in the input folder."}),
                "vae": ("VAE", {"tooltip": "H3's video VAE."}),
                "audio_vae": ("VAE", {"tooltip": "H3's audio VAE."}),
                "start": (
                    "INT",
                    {
                        "default": 0,
                        "min": -3400,
                        "max": 3400,
                        "tooltip": "First frame. Negative numbers count from the end.",
                    },
                ),
                "frames": (
                    "INT",
                    {
                        "default": 39,
                        "min": HOLD_FRAMES,
                        "max": 362,
                        "tooltip": "Frames to read. Cut to 17n + 5, and to what the video has.",
                    },
                ),
            }
        }

    @classmethod
    def VALIDATE_INPUTS(cls, clip=""):
        return missing(clip)

    def read(self, clip, vae, audio_vae, start, frames):
        from comfy_api.input_impl import VideoFromFile

        video = VideoFromFile(folder_paths.get_annotated_filepath(clip)).get_components()
        if abs(float(video.frame_rate) - 24) > 0.01:
            raise ValueError(f"Countdown Studio: {clip} is not 24 frames a second")
        count = len(video.images)
        first = max(0, start + count if start < 0 else start)
        frames = min(frames, count - first)
        if frames < HOLD_FRAMES:
            raise ValueError(f"Countdown Studio: {clip} is too short to join")
        frames -= (frames - 5) % CYCLE_FRAMES
        # H3 encodes 17 frames at a time, each on its own, so a part comes out as it would in a
        # whole clip that starts on it.
        picture = vae.encode(video.images[first : first + frames, :, :, :3])
        sound = self.sound(video, audio_vae, first, frames)
        return ({"samples": comfy.nested_tensor.NestedTensor((picture, sound))},)

    @staticmethod
    def sound(video, vae, first, frames):
        rate, step, spare = 32000, 800, 40
        steps = sound_at(frames)
        # The part itself with a second either side, so its edges sound like the middle.
        begin = round(first / 24 * rate) - spare * step
        wave = torch.zeros(1, 2, (steps + 2 * spare) * step)
        if video.audio is not None:
            heard = resample(video.audio["waveform"][:1].float().cpu(), video.audio["sample_rate"], rate)
            heard = heard[:, :2] if heard.shape[1] > 1 else heard.expand(1, 2, -1)
            part = heard[..., max(0, begin) : max(0, begin + wave.shape[-1])]
            at = max(0, -begin)
            wave[..., at : at + part.shape[-1]] = part
        return vae.encode(wave.movedim(1, -1))[..., spare : spare + steps]


class CountdownHoldLook:
    CATEGORY = "Countdown Studio"
    DESCRIPTION = (
        "Goes right after the sampler. Pulls the clip's color, brightness and texture back toward "
        "an earlier take, so a chain of joined clips doesn't drift. Held frames stay as they are."
    )
    RETURN_TYPES = ("LATENT",)
    FUNCTION = "apply"

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "latent": ("LATENT",),
                "held_start": ("BOOLEAN", {"default": False}),
                "held_end": ("BOOLEAN", {"default": False}),
            },
            "optional": {
                "look_take": (
                    "STRING",
                    {"default": "", "tooltip": "Take with the look, in ComfyUI's input folder."},
                ),
                "look_latent": ("LATENT", {"tooltip": "In place of look_take."}),
            },
        }

    @classmethod
    def VALIDATE_INPUTS(cls, look_take=""):
        return missing(look_take)

    def apply(self, latent, held_start, held_end, look_take="", look_latent=None):
        take = pick(look_take, look_latent)
        if take is None:
            return (latent,)
        video, audio = streams(latent)
        video = hold_look(video, take[0], HOLD_STEPS * held_start, HOLD_STEPS * held_end)
        out = dict(latent)
        out["samples"] = comfy.nested_tensor.NestedTensor((video, audio))
        return (out,)


class CountdownRedoPart:
    CATEGORY = "Countdown Studio"
    DESCRIPTION = (
        "Goes between the H3 latent and the sampler. Puts a whole take in the clip and unlocks only "
        "the steps that hold the given frames, so the sampler makes those again. The sound is kept."
    )
    RETURN_TYPES = ("LATENT",)
    FUNCTION = "redo"

    @classmethod
    def INPUT_TYPES(cls):
        frame = {"default": 0, "min": 0, "max": 3400}
        return {
            "required": {
                "latent": ("LATENT",),
                "first": ("INT", {**frame, "tooltip": "First frame to make again, from 0."}),
                "last": ("INT", {**frame, "tooltip": "Last frame to make again."}),
            },
            "optional": {
                "take": (
                    "STRING",
                    {"default": "", "tooltip": "The take, in ComfyUI's input folder."},
                ),
                "take_latent": ("LATENT", {"tooltip": "In place of take."}),
            },
        }

    @classmethod
    def VALIDATE_INPUTS(cls, take=""):
        return missing(take)

    def redo(self, latent, first, last, take="", take_latent=None):
        old = pick(take, take_latent)
        if old is None:
            raise ValueError("Countdown Studio: no take was given to make a part of again")
        video, audio = streams(latent)
        for a, b in zip(old, (video, audio)):
            if a.shape[1:] != b.shape[1:]:
                raise ValueError(
                    "Countdown Studio: the take and this clip are not the same size and length"
                )
        start, end = step_of(first), step_of(last) + 1
        if not 0 <= start < end <= video.shape[2]:
            raise ValueError(f"Countdown Studio: the take has no frames {first} to {last}")
        video_mask = torch.zeros(video.shape)
        video_mask[:, :, start:end] = 1
        out = dict(latent)
        out["samples"] = comfy.nested_tensor.NestedTensor(
            tuple(a.to(b).expand_as(b).clone() for a, b in zip(old, (video, audio)))
        )
        out["noise_mask"] = comfy.nested_tensor.NestedTensor((video_mask, torch.zeros(audio.shape)))
        return (out,)


class CountdownLoadTake:
    CATEGORY = "Countdown Studio"
    DESCRIPTION = "Loads the latent of a take saved by Save Take Data."
    RETURN_TYPES = ("LATENT",)
    FUNCTION = "load"

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "take": (
                    "STRING",
                    {"default": "", "tooltip": "The take, in ComfyUI's input folder."},
                ),
            }
        }

    @classmethod
    def VALIDATE_INPUTS(cls, take=""):
        return missing(take)

    def load(self, take):
        return ({"samples": comfy.nested_tensor.NestedTensor(load_take(take))},)


class CountdownRefineTake:
    CATEGORY = "Countdown Studio"
    DESCRIPTION = (
        "Goes between the H3 latent and a sampler that does only its last steps. Puts an upscaled "
        "take in the clip and holds its sound, so lips stay in time. Frames shared with a joined "
        "take come from that take's own upscaled copy."
    )
    RETURN_TYPES = ("LATENT",)
    FUNCTION = "refine"

    @classmethod
    def INPUT_TYPES(cls):
        frames = {"default": 0, "min": 0, "max": 3400, "step": CYCLE_FRAMES}
        return {
            "required": {
                "latent": ("LATENT",),
                "take_latent": ("LATENT", {"tooltip": "The take, upscaled to this clip's size."}),
            },
            "optional": {
                "start_take": (
                    "STRING",
                    {"default": "", "tooltip": "Upscaled take that this one carries on from."},
                ),
                "start_drop": (
                    "INT",
                    {**frames, "tooltip": "Frames left off that take's end first."},
                ),
                "end_take": (
                    "STRING",
                    {"default": "", "tooltip": "Upscaled take that this one leads into."},
                ),
                "end_skip": (
                    "INT",
                    {**frames, "tooltip": "Frames left off that take's start first."},
                ),
            },
        }

    @classmethod
    def VALIDATE_INPUTS(cls, start_take="", end_take=""):
        return missing(start_take, end_take)

    def refine(self, latent, take_latent, start_take="", start_drop=0, end_take="", end_skip=0):
        video, audio = streams(latent)
        for a, b in zip(streams(take_latent), (video, audio)):
            if a.shape[1:] != b.shape[1:]:
                raise ValueError(
                    "Countdown Studio: the upscaled take and this clip are not the same size and length"
                )
        big, sound = (
            a.to(b).expand_as(b).clone() for a, b in zip(streams(take_latent), (video, audio))
        )
        video_mask = torch.ones(big.shape)
        if start_take:
            take = load_take(start_take)[0]
            fits(take, big, "earlier")
            first = take.shape[2] - cycle_steps(start_drop, "start_drop") - HOLD_STEPS
            if first < 0 or first % 5:
                raise ValueError("Countdown Studio: the earlier take is too short to carry on from")
            big[:, :, :HOLD_STEPS] = take[:, :, first : first + HOLD_STEPS].to(big)
            video_mask[:, :, :HOLD_STEPS] = 0
        if end_take:
            take = load_take(end_take)[0]
            fits(take, big, "later")
            first = cycle_steps(end_skip, "end_skip")
            if first + HOLD_STEPS > take.shape[2]:
                raise ValueError("Countdown Studio: the later take is too short to lead into")
            big[:, :, -HOLD_STEPS:] = take[:, :, first : first + HOLD_STEPS].to(big)
            video_mask[:, :, -HOLD_STEPS:] = 0
        out = dict(latent)
        out["samples"] = comfy.nested_tensor.NestedTensor((big, sound))
        out["noise_mask"] = comfy.nested_tensor.NestedTensor((video_mask, torch.zeros(sound.shape)))
        return (out,)


NODE_CLASS_MAPPINGS = {
    "CountdownSaveTake": CountdownSaveTake,
    "CountdownHoldEnds": CountdownHoldEnds,
    "CountdownReadClip": CountdownReadClip,
    "CountdownHoldLook": CountdownHoldLook,
    "CountdownRedoPart": CountdownRedoPart,
    "CountdownLoadTake": CountdownLoadTake,
    "CountdownRefineTake": CountdownRefineTake,
}
NODE_DISPLAY_NAME_MAPPINGS = {
    "CountdownSaveTake": "Save Take Data (Countdown Studio)",
    "CountdownHoldEnds": "Hold Ends (Countdown Studio)",
    "CountdownReadClip": "Read Clip (Countdown Studio)",
    "CountdownHoldLook": "Hold Look (Countdown Studio)",
    "CountdownRedoPart": "Redo Part (Countdown Studio)",
    "CountdownLoadTake": "Load Take (Countdown Studio)",
    "CountdownRefineTake": "Refine Take (Countdown Studio)",
}
