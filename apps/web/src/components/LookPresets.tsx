import { useState } from 'react';
import { LOOKS } from '../looks';
import { Chip, btnLink } from './ui';

const isPreset = (text: string) => LOOKS.some((l) => l.text === text);

/**
 * Badges that write a ready-made look into the direction. The text stays the filmmaker's to edit.
 * Their own words (or an edited preset) are kept aside when a badge replaces them.
 */
export function LookPresets({
  value,
  onChange,
}: {
  value: string;
  onChange: (text: string) => void;
}) {
  const [own, setOwn] = useState('');

  const apply = (text: string) => {
    if (value.trim() && !isPreset(value)) setOwn(value);
    onChange(text);
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      <div role="group" aria-label="Ready-made looks" className="flex flex-wrap gap-2">
        {LOOKS.map((l) => {
          const on = value === l.text;
          return (
            // Clicking the badge that is on takes its text out again.
            <Chip key={l.name} on={on} onClick={() => apply(on ? '' : l.text)}>
              <span className="flex items-center gap-2">
                <span aria-hidden="true" className="flex h-3.5 w-6 overflow-hidden rounded-sm">
                  {l.colors.map((c) => (
                    <span key={c} className="flex-1" style={{ background: c }} />
                  ))}
                </span>
                {l.name}
              </span>
            </Chip>
          );
        })}
      </div>
      {own && own !== value && (
        <button type="button" className={`${btnLink} px-1!`} onClick={() => apply(own)}>
          Put my own text back
        </button>
      )}
    </div>
  );
}
