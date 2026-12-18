import { useState } from "react";
import * as api from "../lib/api";
import { navigate } from "../lib/route";
import { ErrorLine, useAction } from "../components";

function normalize(raw: string): string {
  const url = raw.trim().replace(/\/+$/, "");
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`;
}

export function Server({ defaultServer, onChosen }: { defaultServer: string; onChosen: (url: string) => void }) {
  const [custom, setCustom] = useState(false);
  const [url, setUrl] = useState("");
  const { busy, error, run } = useAction();
  const target = custom ? normalize(url) : defaultServer;
  const ready = !custom || url.trim() !== "";

  const next = async () => {
    const ok = await run(async () => {
      await api.checkServer(target);
      return true;
    });
    if (ok) {
      onChosen(target);
      navigate("#/auth");
    }
  };

  return (
    <main className="screen">
      <h1>Choose a server</h1>
      <div className="card">
        {!custom ? (
          <>
            <strong>Official server</strong>
            <small>{defaultServer}</small>
            <button className="link" onClick={() => setCustom(true)}>
              Use a custom server
            </button>
          </>
        ) : (
          <>
            <label>
              Server URL
              <input
                value={url}
                placeholder="https://porchlight.example.com"
                autoFocus
                onChange={(e) => setUrl(e.target.value)}
              />
            </label>
            <button className="link" onClick={() => setCustom(false)}>
              Use the official server
            </button>
          </>
        )}
      </div>
      <ErrorLine message={error} />
      <button className="primary" disabled={busy || !ready} onClick={next}>
        {busy ? "Checking…" : "Continue"}
      </button>
    </main>
  );
}
