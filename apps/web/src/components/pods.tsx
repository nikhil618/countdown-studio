import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import type { Pod, PodAuth } from '@studio/shared';
import { api } from '../api';
import { ErrorText, btnPrimary, input, mono, select } from './ui';

const lbl = 'flex min-w-0 flex-col gap-1 text-[13px] text-muted';

export const STATE: Record<Pod['state'], [string, boolean]> = {
  unknown: ['Added, checking soon', false],
  ready: ['Working', false],
  offline: ['Not answering', true],
  auth_failed: ['Password refused', true],
  no_password: ['Password not in .env', true],
};

/** Checked workflows this pod lacks something for: those in use, and those nothing needs now. */
export function lacking(p: Pod) {
  const bad = (p.checks ?? []).filter((c) => c.missing_nodes.length || c.missing_models.length);
  return {
    used: bad.filter((c) => c.in_use !== false),
    unused: bad.filter((c) => c.in_use === false),
  };
}

/** A quiet, closed note naming the workflows that aren't set up on this pod and aren't in use. */
export function NotSetUp({ p }: { p: Pod }) {
  const { unused } = lacking(p);
  if (!unused.length) return null;
  return (
    <details className="text-[13px] text-muted">
      <summary className="cursor-pointer">
        {unused.length === 1
          ? '1 workflow you don’t use isn’t set up'
          : `${unused.length} workflows you don’t use aren’t set up`}
      </summary>
      <p className="mt-1.5 mb-0">
        {unused.map((c) => c.name).join(', ')}. Nothing to do unless you choose one in Settings.
      </p>
    </details>
  );
}

const UPSCALE_LACKS = {
  comfyui: 'update ComfyUI to 0.44 or later and restart it.',
  studio_nodes:
    'copy pod/countdown_continuity into ComfyUI/custom_nodes again and restart ComfyUI.',
  model:
    'ComfyUI doesn’t list the upscale model. Run the newest pod/get-draft-files.sh on it, even if the file is there: it also links it where ComfyUI looks. Then restart ComfyUI.',
};

export function podMeta(p: Pod): string {
  if (p.state === 'offline')
    return `${p.last_error ?? 'No answer.'} Start it again in RunPod, then it rejoins by itself.`;
  if (p.state === 'auth_failed')
    return `The pod refused the password in ${p.password_env}. Check the value in .env, then restart the studio.`;
  if (p.state === 'no_password')
    return `${p.password_env} is not set in .env yet. Add it, then restart the studio.`;
  const mem = p.memory;
  const sizes = [
    mem?.vram_total_gb ? `${mem.vram_total_gb} GB VRAM` : null,
    mem?.ram_total_gb ? `${mem.ram_total_gb} GB RAM` : null,
  ].filter(Boolean);
  const parts = [
    p.gpu ? `${p.gpu}${sizes.length ? ` (${sizes.join(', ')})` : ''}.` : undefined,
    mem && mem.warnings.length === 0 ? 'Keeps models loaded between jobs.' : undefined,
  ];
  if (p.checks) {
    const { used: bad, unused } = lacking(p);
    parts.push(
      bad.length
        ? `Missing pieces for ${bad.map((c) => c.name).join(', ')}. See Workflows.`
        : unused.length
          ? 'Has every node and model the workflows you use need.'
          : 'Has every node and model the workflows need.',
    );
    if (p.checks.some((c) => c.upscale_lacks === null)) parts.push('Can upscale takes.');
    else if (p.checks.some((c) => c.studio_nodes && c.upscale_lacks))
      parts.push(
        `Can’t upscale takes yet: ${UPSCALE_LACKS[p.checks.find((c) => c.upscale_lacks)!.upscale_lacks!]}`,
      );
    if (p.checks.some((c) => c.flashvsr)) parts.push('Can upscale with FlashVSR.');
    if (p.checks.some((c) => c.studio_nodes) && !p.checks.some((c) => c.speed_lora))
      parts.push('Can’t render drafts yet: run pod/get-draft-files.sh on it for the speed LoRA.');
    const lacks = (k: 'studio_nodes' | 'studio_extras' | 'studio_redo' | 'sparse_attention') =>
      p.checks!.some((c) => c[k] === false) && !p.checks!.some((c) => c[k]);
    if (lacks('studio_nodes'))
      parts.push(
        'Can’t save take data or join shots yet: copy pod/countdown_continuity into ComfyUI/custom_nodes and restart ComfyUI.',
      );
    else if (lacks('studio_extras'))
      parts.push(
        'Its Countdown nodes are an older copy, so it can’t hold a look or join takes without saved data: copy pod/countdown_continuity into ComfyUI/custom_nodes again and restart ComfyUI.',
      );
    else if (lacks('studio_redo'))
      parts.push(
        'Its Countdown nodes are an older copy, so it can’t make part of a take again: copy pod/countdown_continuity into ComfyUI/custom_nodes again and restart ComfyUI.',
      );
    if (lacks('sparse_attention'))
      parts.push('Renders H3 shots at the normal speed: the faster attention needs ComfyUI 0.48.');
    else if (p.checks.some((c) => c.sparse_attention)) parts.push('Has the faster H3 attention.');
  }
  if (p.active_jobs) parts.push(`${p.active_jobs} job${p.active_jobs === 1 ? '' : 's'} running.`);
  return parts.filter(Boolean).join(' ') || 'Not checked yet.';
}

/** Adds a pod: its ComfyUI address, sign-in, and the name of its password in .env. */
export function AddPodForm({ nextN, onAdded }: { nextN: number; onAdded: (p: Pod) => void }) {
  const blank = {
    url: '',
    env: '',
    auth: 'basic' as PodAuth,
    username: '',
    many: 1,
    rate: '',
  };
  const [form, setForm] = useState(blank);
  const add = useMutation({
    mutationFn: () =>
      api.createPod({
        name: `Pod ${nextN}`,
        url: form.url.trim(),
        auth: form.auth,
        username: form.username.trim(),
        password_env: form.auth === 'none' ? '' : form.env.trim() || `POD_${nextN}_PASSWORD`,
        max_concurrent: form.many,
        hourly_rate: form.rate ? Number(form.rate) : null,
      }),
    onSuccess: (p) => {
      setForm(blank);
      onAdded(p);
    },
  });
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (form.url.trim()) add.mutate();
      }}
      className="flex flex-col gap-3"
    >
      <h3 className="m-0 text-[15px] font-medium">Add a pod</h3>
      <label className={lbl}>
        ComfyUI address
        <input
          type="url"
          className={input}
          value={form.url}
          onChange={(e) => setForm({ ...form, url: e.target.value })}
          placeholder="https://[pod id]-8188.proxy.runpod.net"
        />
      </label>
      <div className="flex flex-wrap gap-3">
        <label className={`${lbl} flex-[1_1_160px]`}>
          Sign-in
          <select
            className={select}
            value={form.auth}
            onChange={(e) => setForm({ ...form, auth: e.target.value as PodAuth })}
          >
            <option value="basic">User name and password</option>
            <option value="bearer">Token</option>
            <option value="none">None</option>
          </select>
        </label>
        {form.auth === 'basic' && (
          <label className={`${lbl} flex-[1_1_140px]`}>
            User name
            <input
              className={input}
              value={form.username}
              onChange={(e) => setForm({ ...form, username: e.target.value })}
            />
          </label>
        )}
        {form.auth !== 'none' && (
          <label className={`${lbl} flex-[3_1_200px]`}>
            {form.auth === 'bearer' ? 'Token name in .env' : 'Password name in .env'}
            <input
              className={`${input} ${mono}`}
              value={form.env}
              placeholder={`POD_${nextN}_PASSWORD`}
              onChange={(e) =>
                setForm({
                  ...form,
                  env: e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_'),
                })
              }
            />
          </label>
        )}
      </div>
      <div className="flex flex-wrap gap-3">
        <label className={`${lbl} flex-[1_1_100px]`}>
          Shots at once
          <input
            type="number"
            min={1}
            max={16}
            className={input}
            value={form.many}
            onChange={(e) => setForm({ ...form, many: Math.max(1, Number(e.target.value) || 1) })}
          />
        </label>
        <label className={`${lbl} flex-[1_1_120px]`}>
          Dollars an hour
          <input
            type="number"
            min={0}
            step={0.01}
            className={input}
            value={form.rate}
            placeholder="Optional"
            onChange={(e) => setForm({ ...form, rate: e.target.value })}
          />
        </label>
      </div>
      <ErrorText error={add.error} />
      <div className="flex flex-wrap items-center gap-x-3.5 gap-y-2">
        <button
          type="submit"
          className={btnPrimary}
          disabled={
            !form.url.trim() || (form.auth === 'basic' && !form.username.trim()) || add.isPending
          }
        >
          Add pod
        </button>
        <span className="flex-[1_1_200px] text-[13px] text-muted">
          Type the name only. The password stays in your .env file. With a rate set, Render shows
          dollars next to GPU time.
        </span>
      </div>
    </form>
  );
}
