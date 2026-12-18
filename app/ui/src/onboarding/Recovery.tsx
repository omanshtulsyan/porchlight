import { useState } from "react";
import { navigate } from "../lib/route";

export function Recovery({ code }: { code: string }) {
  const [saved, setSaved] = useState(false);
  return (
    <main className="screen">
      <h1>Your recovery code</h1>
      <p className="lede">This is the only way back into your account if you forget your password. It is shown once.</p>
      <div className="card recovery-code">
        <code>{code}</code>
        <button className="link" onClick={() => void navigator.clipboard?.writeText(code)}>
          Copy
        </button>
      </div>
      <label className="check">
        <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />I saved my recovery code
      </label>
      <button className="primary" disabled={!saved} onClick={() => navigate("#/startup")}>
        Continue
      </button>
    </main>
  );
}
