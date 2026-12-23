import { sectionsFor } from '@studio/shared';
import { mono } from './ui';

/** An H3 prompt section by section, to read or to edit. */
export function PromptSections({
  sections,
  onEdit,
  lockStudio,
}: {
  sections: Record<string, string>;
  /** Given while editing: gets every section after each change. */
  onEdit?: (next: Record<string, string>) => void;
  /** Keeps what the studio writes from the refs and the library as text while editing. */
  lockStudio?: boolean;
}) {
  return sectionsFor(sections).map((s) => {
    const studio = 'by' in s && s.by === 'studio';
    const text = sections[s.key] ?? '';
    return (
      <div key={s.key} className="flex flex-col gap-1">
        <h3 className={`m-0 text-[13px] font-medium text-accent ${mono}`}>
          [{s.header}]
          {studio && (
            <span className="ml-2 font-sans font-normal text-faint">
              from the shot’s refs and the library
            </span>
          )}
        </h3>
        {onEdit && !(studio && lockStudio) ? (
          <textarea
            aria-label={s.header}
            value={text}
            onChange={(e) => onEdit({ ...sections, [s.key]: e.target.value })}
            rows={Math.min(12, Math.max(2, text.split('\n').length + 1))}
            className="field-sizing-content max-h-[320px] w-full resize-y rounded-md border border-[#75798c] bg-ground p-2.5 text-sm leading-relaxed text-ink"
          />
        ) : (
          <p className="m-0 text-sm leading-relaxed whitespace-pre-wrap">
            {text || <span className="text-faint">Empty</span>}
          </p>
        )}
      </div>
    );
  });
}
