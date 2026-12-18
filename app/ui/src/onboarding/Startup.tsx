import { useState } from "react";
import * as api from "../lib/api";
import { ErrorLine, useAction } from "../components";

export function Startup() {
  const [on, setOn] = useState(true);
  const { busy, error, run } = useAction();
  const done = async () => {
    await run(async () => {
      await api.setAutostart(on);
      await api.closeDashboard();
    });
  };
  return (
    <main className="screen">
      <h1>You're all set</h1>
      <p className="lede">Porchlight lives in your menu bar. Click it any time to see who's around.</p>
      <label className="check">
        <input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} />
        Start Porchlight when I log in
      </label>
      <ErrorLine message={error} />
      <button className="primary" disabled={busy} onClick={done}>
        Done
      </button>
    </main>
  );
}
