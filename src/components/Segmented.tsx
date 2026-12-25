/** A segmented row as a radio group: one Tab stop, and the arrow keys pick the next option. */
export function Segmented<T>({
  className = "",
  labelledBy,
  options,
  value,
  onChange,
  disabled,
}: {
  className?: string;
  labelledBy: string;
  options: readonly (readonly [T, React.ReactNode])[];
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
}) {
  function onKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const step =
      e.key === "ArrowRight" || e.key === "ArrowDown" ? 1
      : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1
      : 0;
    if (!step) return;
    e.preventDefault();
    const next = (options.findIndex(([v]) => v === value) + step + options.length) % options.length;
    onChange(options[next][0]);
    e.currentTarget.querySelectorAll<HTMLElement>(".seg-opt")[next].focus();
  }

  return (
    <div className={`seg ${className}`.trim()} role="radiogroup" aria-labelledby={labelledBy} onKeyDown={onKeyDown}>
      {options.map(([v, content]) => (
        <button
          key={String(v)}
          type="button"
          role="radio"
          aria-checked={value === v}
          tabIndex={value === v ? 0 : -1}
          className="seg-opt"
          onClick={() => onChange(v)}
          disabled={disabled}
        >
          {content}
        </button>
      ))}
    </div>
  );
}
