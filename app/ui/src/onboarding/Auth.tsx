import { useState, type FormEvent } from "react";
import * as api from "../lib/api";
import { navigate } from "../lib/route";
import { ErrorLine, useAction } from "../components";

type Mode = "signup" | "login" | "recover";
const SHORT_PW = "Password must be at least 10 characters";

export function Auth({ server, onRecovery }: { server: string; onRecovery: (code: string) => void }) {
  const [mode, setMode] = useState<Mode>("signup");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [recoveryCode, setRecoveryCode] = useState("");
  const { busy, error, run, setError } = useAction();

  const switchMode = (m: Mode) => {
    setMode(m);
    setError(null);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (mode !== "login" && password.length < 10) {
      setError(SHORT_PW);
      return;
    }
    if (mode === "login") {
      const ok = await run(async () => (await api.logIn(server, username, password), true));
      if (ok) navigate("#/startup");
    } else if (mode === "signup") {
      const r = await run(() => api.signUp(server, username, password));
      if (r) onRecovery(r.recoveryCode);
    } else {
      const r = await run(() => api.recover(server, username, recoveryCode, password));
      if (r) onRecovery(r.recoveryCode);
    }
  };

  const tab = (m: "signup" | "login", label: string) => (
    <button
      type="button"
      role="tab"
      aria-selected={mode === m || (m === "login" && mode === "recover")}
      className={mode === m || (m === "login" && mode === "recover") ? "tab active" : "tab"}
      onClick={() => switchMode(m)}
    >
      {label}
    </button>
  );

  return (
    <main className="screen">
      <div role="tablist" className="tabs">
        {tab("signup", "Sign up")}
        {tab("login", "Log in")}
      </div>
      <form className="card form" onSubmit={submit}>
        {mode === "recover" && <p className="hint">Enter your recovery code and choose a new password.</p>}
        <label>
          Username
          <input
            value={username}
            autoCapitalize="none"
            autoComplete="username"
            onChange={(e) => setUsername(e.target.value)}
          />
        </label>
        {mode === "recover" && (
          <label>
            Recovery code
            <input value={recoveryCode} autoComplete="off" onChange={(e) => setRecoveryCode(e.target.value)} />
          </label>
        )}
        <label>
          {mode === "recover" ? "New password" : "Password"}
          <input
            type="password"
            value={password}
            autoComplete={mode === "login" ? "current-password" : "new-password"}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        {mode !== "login" && <small>At least 10 characters. Usernames: a–z, 0–9 and _, 3–20 characters.</small>}
        <ErrorLine message={error} />
        <button className="primary" type="submit" disabled={busy}>
          {mode === "signup" ? "Create account" : mode === "login" ? "Log in" : "Reset password"}
        </button>
        {mode === "login" && (
          <button type="button" className="link" onClick={() => switchMode("recover")}>
            Forgot password?
          </button>
        )}
        {mode === "recover" && (
          <button type="button" className="link" onClick={() => switchMode("login")}>
            Back to log in
          </button>
        )}
      </form>
    </main>
  );
}
