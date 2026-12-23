"""Pulls a finished clip's color, brightness and texture back toward the first take of its chain.

Adapted from ComfyUI-MiniMaxH3-PrefixStream (closed_loop_21d_anchor.py, root_photo_anchor.py and
anchor_sink.py), Copyright (c) 2026 knoic, MIT License: see LICENSE-PrefixStream in this folder.
Changed here: it runs on the finished latent, and leaves held frames alone at both ends.

Three of the 24 picture channels' directions carry plain color. Exposure is corrected in those,
and slow drift in texture in the other 21. A clip whose framing or light is really different is
left as it is, more so the further off it is.
"""

import math

import torch
import torch.nn.functional as F

# What each latent channel adds to red, green and blue, measured on H3's own decoder.
RGB = torch.tensor([
    [-0.02252, -0.13810, -0.19028],
    [-0.02440,  0.08436, -0.00816],
    [ 0.46502,  0.34886,  0.23580],
    [ 0.05748, -0.04932, -0.19152],
    [-0.01006,  0.07396, -0.05340],
    [ 0.02634,  0.03612, -0.01042],
    [ 0.00988, -0.01632,  0.01990],
    [-0.00684, -0.01128, -0.01076],
    [-0.02616,  0.00254,  0.01018],
    [ 0.17552,  0.11846,  0.16180],
    [ 0.00640,  0.02706,  0.01838],
    [-0.00342, -0.00462,  0.01152],
    [-0.00130, -0.00028,  0.01994],
    [-0.03540, -0.03168, -0.03284],
    [-0.00282,  0.00004,  0.01850],
    [-0.00400,  0.00498, -0.00900],
    [ 0.00036, -0.00226, -0.01132],
    [ 0.00302,  0.00302,  0.01186],
    [ 0.00364,  0.00462,  0.00204],
    [ 0.00782,  0.00732,  0.01816],
    [-0.00130,  0.00140, -0.00164],
    [ 0.00016,  0.00284, -0.00092],
    [-0.01400, -0.00748, -0.00710],
    [ 0.00004,  0.00406,  0.00462],
])
RAMP_STEPS = 4


def _operators():
    u, s, vh = torch.linalg.svd(RGB.double(), full_matrices=False)
    damp = torch.tensor([0.0002, 0.0002, 0.0005], dtype=torch.float64)
    to_latent = (vh.T @ torch.diag(s / (s * s + damp)) @ u.T).float()
    q, _ = torch.linalg.qr(RGB)
    rest = torch.eye(24) - q @ q.T
    values, vectors = torch.linalg.eigh(rest)
    return to_latent, rest, vectors[:, values > 0.5].contiguous()


def _mix(x, m):
    return torch.einsum("bdthw,dc->bcthw", x, m)


def _fade(gap, start, width):
    """1 up to `start`, then down to 0 over `width`."""
    return 1.0 if gap <= start else max(0.0, 1.0 - (gap - start) / width)


def _cycle_means(x, offset, rest):
    """The mean of each of the cycle's five steps, with odd cycles counting for less."""
    means = x.mean((-2, -1)).transpose(1, 2)
    n = means.shape[1] // 5
    cycles = means[:, : 5 * n].reshape(1, n, 5, 24).roll(offset, 2)
    away = (cycles - cycles.median(1, keepdim=True).values).square().mean(-1, keepdim=True).sqrt()
    w = (0.15 / away.clamp_min(1e-6)).clamp_max(1.0) if n > 2 else torch.ones_like(away)
    return ((cycles * w).sum(1) / w.sum(1)) @ rest


def _bands(x):
    """Coarse, middle and fine detail."""
    b, c, t, h, w = x.shape
    z = x.transpose(1, 2).reshape(b * t, c, h, w)
    s3 = F.avg_pool2d(F.pad(z, (1, 1, 1, 1), mode="replicate"), 3, 1)
    s7 = F.avg_pool2d(F.pad(z, (3, 3, 3, 3), mode="replicate"), 7, 1)
    parts = (s7 - s7.mean((-2, -1), keepdim=True), s3 - s7, z - s3)
    return [p.reshape(b, t, c, h, w).transpose(1, 2) for p in parts]


def _color(root, body, phase, to_latent):
    """Exposure and contrast, only where the middle and the highlights moved the same way."""
    r, v = _mix(root, RGB.to(root)), _mix(body, RGB.to(body))
    levels = torch.tensor([0.1, 0.5, 0.9]).to(v)
    delta = torch.zeros_like(v)
    # The first step of a cycle covers one frame, the others four, so they are compared apart.
    for first in (True, False):
        ri = [t for t in range(r.shape[2]) if (t % 5 == 0) == first]
        vi = [t for t in range(v.shape[2]) if ((phase + t) % 5 == 0) == first]
        if not ri or not vi:
            continue
        # quantile() takes at most 16 million values, so a large clip is sampled.
        pick = lambda x, at: x[0, :, at].reshape(3, -1)[:, :: 1 + len(at) * x.shape[3] * x.shape[4] // 4_000_000]
        lo_r, mid_r, hi_r = torch.quantile(pick(r, ri), levels, dim=1)
        lo_v, mid_v, hi_v = torch.quantile(pick(v, vi), levels, dim=1)
        strength = _fade((mid_v - mid_r).abs().mean().item(), 0.35, 0.25)
        mid, hi = mid_r - mid_v, hi_r - hi_v
        up, down = (mid > 0) & (hi > 0), (mid < 0) & (hi < 0)
        none = torch.zeros_like(mid)
        shift = torch.where(up, torch.minimum(mid, hi).clamp(0, 0.18), none)
        shift = torch.where(down, torch.maximum(mid, hi).clamp(-0.18, 0), shift)
        spread = (hi_r - lo_r).clamp_min(1e-3) / (hi_v - lo_v).clamp_min(1e-3)
        scale = torch.where(up | down, spread.clamp(0.92, 1.12), torch.ones_like(mid))
        shape = (1, 3, 1, 1, 1)
        delta[:, :, vi] = strength * (
            (scale - 1).view(shape) * (v[:, :, vi] - mid_v.view(shape)) + shift.view(shape)
        )
    return _mix(delta, to_latent.to(delta))


def _texture(root, body, phase, rest, basis):
    """Means, spread and detail in the 21 directions that aren't plain color."""
    rgb = RGB.to(body)
    rest, basis = rest.to(body), basis.to(body)
    gap = (_mix(body, rgb).median() - _mix(root, rgb).median()).abs().item()
    same_light = _fade(gap, 0.35, 0.25)
    if same_light <= 1e-4:
        return torch.zeros_like(body)

    # Slow drift of each channel's mean.
    drift = _cycle_means(body, phase, rest) - _cycle_means(root, 0, rest)
    same_view = _fade(drift.square().mean().sqrt().item(), 0.18, 0.20)
    at = (torch.arange(body.shape[2], device=body.device) + phase) % 5
    shift = (drift.clamp(-0.14, 0.14) * same_light * same_view)[:, at]
    delta = -shift.transpose(1, 2)[..., None, None]
    delta = delta.expand_as(body).clone()

    # Spread that grew, in the directions that carry least of the picture.
    flat = lambda x: _mix(x, basis)[0].flatten(1).T
    r = flat(root)
    r = r - r.mean(0)
    size, turn = torch.linalg.eigh(r.T @ r / max(1, len(r) - 1))
    size, turn = size.flip(0).clamp_min(1e-6), turn.flip(1)
    w = flat(body + delta)
    z = (w - w.mean(0)) @ turn
    ratio = z.square().mean(0).clamp_min(1e-6) / size
    capped = torch.cat([ratio[:6], ratio[6:].clamp(max=1.04)])
    keep = 0.8 * same_light * _fade(ratio[6:].max().item(), 1.60, 0.60)
    dz = z * keep * (torch.sqrt(capped / ratio) - 1)
    delta += _mix((dz @ turn.T).T.reshape(1, 21, *body.shape[2:]), basis.T)

    # Detail at three sizes.
    limits = ((0.92, 1.06), (0.94, 1.15), (0.94, 1.15))
    rms = lambda x: x.square().mean((0, 2, 3, 4), keepdim=True).sqrt().clamp_min(1e-4)
    detail = torch.zeros_like(body)
    for a, b, (low, high) in zip(_bands(_mix(root, rest)), _bands(_mix(body + delta, rest)), limits):
        detail += ((rms(a) / rms(b)).clamp(low, high) - 1) * b
    delta += detail * 0.45 * same_light * same_view
    return _mix(delta, rest)


def hold_look(video, root, start=0, end=0):
    """The clip with the look of `root`. Its first `start` and last `end` steps stay as they are."""
    steps = video.shape[2] - start - end
    if root.shape[1:2] + root.shape[3:] != video.shape[1:2] + video.shape[3:]:
        raise ValueError("Countdown Studio: the look comes from a take of another size")
    if steps < 5 or root.shape[2] < 5:
        return video
    body = video[:, :, start : start + steps].float()
    # H3 slows down and softens as a clip ends.
    root = root[:, :, : max(5, root.shape[2] - 5)].to(body)
    to_latent, rest, basis = _operators()
    phase = start % 5
    delta = _texture(root, body, phase, rest, basis) + _color(root, body, phase, to_latent)
    if not torch.isfinite(delta).all():
        return video
    # It comes in gently next to held frames, so neither join shows a step.
    ramp = torch.ones(steps).to(body)
    n = min(RAMP_STEPS, steps // 2)
    rise = 0.5 - 0.5 * torch.cos(math.pi * torch.arange(1, n + 1).to(body) / (n + 1))
    if start:
        ramp[:n] = rise
    if end:
        ramp[-n:] = rise.flip(0)
    out = video.clone()
    out[:, :, start : start + steps] = (body + delta * ramp.view(1, 1, -1, 1, 1)).to(video)
    return out
