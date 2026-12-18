import { useCallback, useState, type ReactNode } from "react";
import { errMessage } from "./lib/types";

/** Runs async actions, tracking a busy flag and an inline error message. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true);
    setError(null);
    try {
      return await fn();
    } catch (e) {
      setError(errMessage(e));
      return undefined;
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, error, run, setError };
}

export function ErrorLine({ message }: { message: string | null }) {
  return message ? (
    <p className="error" role="alert">
      {message}
    </p>
  ) : null;
}

export function Toggle({
  label,
  checked,
  onChange,
  hint,
  disabled,
}: {
  label: string;
  checked: boolean;
  onChange: (on: boolean) => void;
  hint?: string;
  disabled?: boolean;
}) {
  return (
    <label className="toggle">
      <span className="toggle-text">
        <span>{label}</span>
        {hint && <small>{hint}</small>}
      </span>
      <input
        type="checkbox"
        role="switch"
        aria-label={label}
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
    </label>
  );
}

export function Card({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <section className="card">
      {title && <h2>{title}</h2>}
      {children}
    </section>
  );
}

/** A removable chip list with an "add" field (Enter to add). */
export function ChipList({
  items,
  addLabel,
  onChange,
}: {
  items: string[];
  addLabel: string;
  onChange: (next: string[]) => void;
}) {
  const [draft, setDraft] = useState("");
  const add = (raw: string) => {
    const name = raw.trim();
    if (name && !items.some((i) => i.toLowerCase() === name.toLowerCase())) onChange([...items, name]);
    setDraft("");
  };
  return (
    <div className="chips-block">
      <ul className="chips">
        {items.map((name) => (
          <li key={name} className="chip">
            {name}
            <button type="button" aria-label={`Remove ${name}`} onClick={() => onChange(items.filter((i) => i !== name))}>
              ×
            </button>
          </li>
        ))}
      </ul>
      <input
        aria-label={addLabel}
        placeholder={addLabel}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            add(draft);
          }
        }}
      />
    </div>
  );
}
