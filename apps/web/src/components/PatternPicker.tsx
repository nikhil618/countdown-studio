import type { ProjectPattern } from '@studio/shared';

const CHOICES: { value: ProjectPattern; name: string; about: string }[] = [
  {
    value: 'cuts',
    name: 'Clips with cuts inside',
    about:
      'Each clip plays a whole stretch of the story with a few timed cuts, and everyone in view keeps acting. Fights and chases get quick cuts and the action workflow. Quiet moments can still be one take.',
  },
  {
    value: 'takes',
    name: 'One view per shot',
    about: 'Each shot is one unbroken take, and the cuts happen between shots.',
  },
];

/** How a project's story is broken up. */
export function PatternPicker({
  value,
  onChange,
}: {
  value: ProjectPattern;
  onChange: (p: ProjectPattern) => void;
}) {
  return (
    <fieldset className="m-0 flex flex-col gap-3 border-0 p-0">
      <legend className="pb-2 text-[13px] text-muted">How the story is broken up</legend>
      {CHOICES.map((c) => (
        <label key={c.value} className="flex cursor-pointer items-start gap-2.5 text-[15px]">
          <input
            type="radio"
            name="pattern"
            checked={value === c.value}
            onChange={() => onChange(c.value)}
            className="mt-0.5 h-[18px] w-[18px] flex-none accent-accent"
          />
          <span className="max-w-[640px]">
            {c.name}
            <br />
            <span className="text-[13px] text-muted">{c.about}</span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}
