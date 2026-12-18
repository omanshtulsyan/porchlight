import { useEffect, useState, type FormEvent } from "react";
import * as api from "../lib/api";
import type { UiState } from "../lib/types";
import { Card, ErrorLine, Toggle, useAction } from "../components";

function DisplayName({ current }: { current: string }) {
  const [name, setName] = useState(current);
  const { busy, error, run } = useAction();
  const [saved, setSaved] = useState(false);
  useEffect(() => setName(current), [current]);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await run(async () => (await api.setDisplayName(name.trim()), true));
    setSaved(!!ok);
  };
  return (
    <form className="inline-form" onSubmit={submit}>
      <label className="field grow">
        Display name
        <input value={name} maxLength={32} onChange={(e) => (setName(e.target.value), setSaved(false))} />
      </label>
      <button type="submit" disabled={busy || !name.trim() || name.trim() === current}>
        Save
      </button>
      <ErrorLine message={error} />
      {saved && <p className="ok" role="status">Saved</p>}
    </form>
  );
}

function ChangePassword() {
  const [oldPw, setOldPw] = useState("");
  const [newPw, setNewPw] = useState("");
  const [done, setDone] = useState(false);
  const { busy, error, run, setError } = useAction();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setDone(false);
    if (newPw.length < 10) return setError("Password must be at least 10 characters");
    const ok = await run(async () => (await api.changePassword(oldPw, newPw), true));
    if (ok) {
      setDone(true);
      setOldPw("");
      setNewPw("");
    }
  };
  return (
    <form className="form" onSubmit={submit}>
      <label className="field">
        Current password
        <input type="password" autoComplete="current-password" value={oldPw} onChange={(e) => setOldPw(e.target.value)} />
      </label>
      <label className="field">
        New password
        <input type="password" autoComplete="new-password" value={newPw} onChange={(e) => setNewPw(e.target.value)} />
      </label>
      <ErrorLine message={error} />
      {done && <p className="ok" role="status">Password changed</p>}
      <button type="submit" disabled={busy || !oldPw || !newPw}>
        Change password
      </button>
    </form>
  );
}

function RegenCode() {
  const [pw, setPw] = useState("");
  const [code, setCode] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const r = await run(() => api.regenRecoveryCode(pw));
    if (r) {
      setCode(r.recoveryCode);
      setPw("");
    }
  };
  return (
    <form className="form" onSubmit={submit}>
      <p className="hint">Makes a new recovery code. The old one stops working.</p>
      <label className="field">
        Password
        <input type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} />
      </label>
      <ErrorLine message={error} />
      {code && (
        <div className="recovery-code">
          <code>{code}</code>
          <small>Save it now. It is shown once.</small>
        </div>
      )}
      <button type="submit" disabled={busy || !pw}>
        Regenerate recovery code
      </button>
    </form>
  );
}

function DeleteAccount() {
  const [open, setOpen] = useState(false);
  const [pw, setPw] = useState("");
  const { busy, error, run } = useAction();
  if (!open) {
    return (
      <button className="danger-outline" onClick={() => setOpen(true)}>
        Delete account…
      </button>
    );
  }
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        void run(() => api.deleteAccount(pw));
      }}
    >
      <p className="hint">This permanently deletes your account and removes you from your friends' lists.</p>
      <label className="field">
        Password to confirm
        <input type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} />
      </label>
      <ErrorLine message={error} />
      <div className="actions">
        <button type="button" onClick={() => (setOpen(false), setPw(""))}>
          Cancel
        </button>
        <button type="submit" className="danger-solid" disabled={busy || !pw}>
          Delete my account
        </button>
      </div>
    </form>
  );
}

export function Settings({ state }: { state: UiState }) {
  const [autostart, setAutostartState] = useState<boolean | null>(null);
  const { error, run } = useAction();
  const out = useAction();

  useEffect(() => {
    api.getAutostart().then(setAutostartState, () => setAutostartState(false));
  }, []);

  return (
    <>
      <Card>
        <Toggle
          label="Start Porchlight when I log in"
          checked={autostart ?? false}
          disabled={autostart === null}
          onChange={(on) =>
            run(async () => {
              await api.setAutostart(on);
              setAutostartState(on);
            })
          }
        />
        <ErrorLine message={error} />
        <label className="field">
          Server
          <input value={state.server} readOnly />
        </label>
      </Card>
      <Card title="Profile">
        <p className="hint">Signed in as @{state.me?.username}</p>
        <DisplayName current={state.me?.displayName ?? ""} />
      </Card>
      <Card title="Password">
        <ChangePassword />
      </Card>
      <Card title="Recovery code">
        <RegenCode />
      </Card>
      <Card title="Account">
        <ErrorLine message={out.error} />
        <div className="actions">
          <button disabled={out.busy} onClick={() => out.run(api.logOut)}>
            Log out
          </button>
        </div>
        <DeleteAccount />
      </Card>
    </>
  );
}
