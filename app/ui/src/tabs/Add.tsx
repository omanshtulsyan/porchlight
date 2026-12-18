import { useState, type FormEvent } from "react";
import * as api from "../lib/api";
import type { FriendRequest, UiState } from "../lib/types";
import { Card, ErrorLine, useAction } from "../components";

function RequestRow({ r, incoming }: { r: FriendRequest; incoming: boolean }) {
  const { busy, error, run } = useAction();
  return (
    <li className="row">
      <span className="row-main">
        <span className="row-name">{r.user.displayName || r.user.username}</span>
        <span className="row-line">@{r.user.username}</span>
      </span>
      {incoming ? (
        <>
          <button disabled={busy} aria-label={`Accept ${r.user.username}`} onClick={() => run(() => api.acceptRequest(r.id))}>
            Accept
          </button>
          <button disabled={busy} aria-label={`Decline ${r.user.username}`} onClick={() => run(() => api.declineRequest(r.id))}>
            Decline
          </button>
        </>
      ) : (
        <span className="row-line">Pending</span>
      )}
      <ErrorLine message={error} />
    </li>
  );
}

export function Add({ state }: { state: UiState }) {
  const [username, setUsername] = useState("");
  const [result, setResult] = useState<string | null>(null);
  const { busy, error, run, setError } = useAction();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const name = username.trim();
    if (!name) return;
    setResult(null);
    const r = await run(() => api.sendFriendRequest(name));
    if (r) {
      setResult(r.status === "accepted" ? "You're now friends" : "Request sent");
      setUsername("");
    }
  };

  return (
    <>
      <Card title="Add a friend">
        <form className="inline-form" onSubmit={submit}>
          <input
            aria-label="Username"
            placeholder="Their exact username"
            autoCapitalize="none"
            value={username}
            onChange={(e) => {
              setUsername(e.target.value);
              setResult(null);
              setError(null);
            }}
          />
          <button className="primary" type="submit" disabled={busy || !username.trim()}>
            Send request
          </button>
        </form>
        <ErrorLine message={error} />
        {result && <p className="ok" role="status">{result}</p>}
      </Card>
      {state.incoming.length > 0 && (
        <Card title="Incoming requests">
          <ul className="rows">
            {state.incoming.map((r) => (
              <RequestRow key={r.id} r={r} incoming />
            ))}
          </ul>
        </Card>
      )}
      {state.outgoing.length > 0 && (
        <Card title="Sent requests">
          <ul className="rows">
            {state.outgoing.map((r) => (
              <RequestRow key={r.id} r={r} incoming={false} />
            ))}
          </ul>
        </Card>
      )}
    </>
  );
}
