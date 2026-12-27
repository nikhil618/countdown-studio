/** The model is working: its last line in a chat, with dots that light up in turn. */
export function Thinking() {
  return (
    <p className="m-0 flex items-baseline gap-1.5 text-muted">
      Thinking
      <span aria-hidden="true" className="flex gap-1">
        {[0, 160, 320].map((ms) => (
          <span
            key={ms}
            className="size-1.5 animate-[thinking_1.2s_ease-in-out_infinite] rounded-full bg-accent motion-reduce:animate-none"
            style={{ animationDelay: `${ms}ms` }}
          />
        ))}
      </span>
    </p>
  );
}
