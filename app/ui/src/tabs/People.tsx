import { useState } from "react";
import * as api from "../lib/api";
import type { PersonUi, UiState, ViewState, Visibility } from "../lib/types";
import { ErrorLine, useAction } from "../components";

const ORDER: Record<ViewState, number> = { online: 0, idle: 1, offline: 2 };
const LEVELS: { value: Visibility; label: string }[] = [
  { value: "full", label: "Full" },
  { value: "status", label: "Status only" },
  { value: "hidden", label: "Hidden" },
];

function Row({ p }: { p: PersonUi }) {
  const [open, setOpen] = useState(false);
  const { run, error } = useAction();
  const name = p.user.displayName || p.user.username;
  const act = async (fn: () => Promise<unknown>) => {
    setOpen(false);
    await run(fn);
  };
  return (
    <li className="row">
      <span className={`dot ${p.presence.state}`} aria-label={p.presence.state} />
      <span className="row-main">
        <span className="row-name">{name}</span>
        <span className="row-line">{p.line}</span>
      </span>
      <button className="icon" aria-label={`Actions for ${name}`} aria-expanded={open} onClick={() => setOpen(!open)}>
        ⋯
      </button>
      {open && (
        <div className="menu" role="menu">
          <div className="menu-title">Visibility</div>
          {LEVELS.map((l) => (
            <button
              key={l.value}
              role="menuitemradio"
              aria-checked={p.visibility === l.value}
              onClick={() => act(() => api.setVisibility(p.user.id, l.value))}
            >
              {p.visibility === l.value ? "✓ " : ""}
              {l.label}
            </button>
          ))}
          <hr />
          {p.isFriend && (
            <button role="menuitem" onClick={() => act(() => api.removeFriend(p.user.id))}>
              Remove friend
            </button>
          )}
          <button role="menuitem" className="danger" onClick={() => act(() => api.blockUser(p.user.id))}>
            Block
          </button>
        </div>
      )}
      <ErrorLine message={error} />
    </li>
  );
}

export function People({ state }: { state: UiState }) {
  const people = [...state.people].sort(
    (a, b) =>
      ORDER[a.presence.state] - ORDER[b.presence.state] ||
      a.user.displayName.localeCompare(b.user.displayName),
  );
  if (people.length === 0) {
    return (
      <div className="empty">
        <p>No one here yet.</p>
        <p>
          Add a friend from the <a href="#/add">Add</a> tab.
        </p>
      </div>
    );
  }
  return (
    <ul className="rows">
      {people.map((p) => (
        <Row key={p.user.id} p={p} />
      ))}
    </ul>
  );
}
