import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

// Raw HTML in the model's reply is not rendered (react-markdown's default), only Markdown.
const C: Components = {
  p: ({ children }) => <p className="m-0">{children}</p>,
  strong: ({ children }) => <strong className="font-semibold text-ink">{children}</strong>,
  em: ({ children }) => <em className="italic">{children}</em>,
  h1: ({ children }) => <h3 className="m-0 text-[17px] font-semibold">{children}</h3>,
  h2: ({ children }) => <h3 className="m-0 text-base font-semibold">{children}</h3>,
  h3: ({ children }) => <h4 className="m-0 text-[15px] font-semibold">{children}</h4>,
  h4: ({ children }) => <h4 className="m-0 text-[15px] font-semibold">{children}</h4>,
  ul: ({ children }) => <ul className="m-0 flex list-disc flex-col gap-1 pl-5">{children}</ul>,
  ol: ({ children }) => <ol className="m-0 flex list-decimal flex-col gap-1 pl-5">{children}</ol>,
  li: ({ children }) => <li className="pl-0.5 marker:text-faint">{children}</li>,
  a: ({ children, href }) => (
    <a href={href} target="_blank" rel="noreferrer noopener">
      {children}
    </a>
  ),
  blockquote: ({ children }) => (
    <blockquote className="m-0 flex flex-col gap-2 border-l-2 border-accent-strong pl-3 text-muted">
      {children}
    </blockquote>
  ),
  code: ({ children, className }) =>
    className ? (
      <code className={className}>{children}</code>
    ) : (
      <code className="rounded bg-white/8 px-1 py-px font-mono text-[0.9em]">{children}</code>
    ),
  pre: ({ children }) => (
    <pre className="m-0 overflow-x-auto rounded-lg bg-[#12131d] p-3 font-mono text-[13px] leading-relaxed">
      {children}
    </pre>
  ),
  hr: () => <hr className="my-1 w-full border-0 border-t border-line" />,
  table: ({ children }) => (
    <div className="overflow-x-auto">
      <table className="border-collapse text-sm">{children}</table>
    </div>
  ),
  th: ({ children }) => (
    <th className="border-b border-line px-2 py-1 text-left font-medium">{children}</th>
  ),
  td: ({ children }) => <td className="border-b border-line/50 px-2 py-1 align-top">{children}</td>,
};

/** Renders a Director reply: bold, lists, headings, code and tables. */
export function Markdown({ text, className = '' }: { text: string; className?: string }) {
  return (
    <div className={`flex flex-col gap-2.5 [overflow-wrap:anywhere] ${className}`}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={C}>
        {text}
      </ReactMarkdown>
    </div>
  );
}
