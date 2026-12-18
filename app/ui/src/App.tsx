import { useEffect, useState } from "react";
import * as api from "./lib/api";
import { navigate, useRoute } from "./lib/route";
import type { UiState } from "./lib/types";
import { Welcome } from "./onboarding/Welcome";
import { Server } from "./onboarding/Server";
import { Auth } from "./onboarding/Auth";
import { Recovery } from "./onboarding/Recovery";
import { Startup } from "./onboarding/Startup";
import { People } from "./tabs/People";
import { Add } from "./tabs/Add";
import { Privacy } from "./tabs/Privacy";
import { Settings } from "./tabs/Settings";

const TABS = [
  { route: "#/people", label: "People" },
  { route: "#/add", label: "Add" },
  { route: "#/privacy", label: "Privacy" },
  { route: "#/settings", label: "Settings" },
] as const;

export function App() {
  const route = useRoute();
  const [state, setState] = useState<UiState | null>(null);
  const [server, setServer] = useState<string | null>(null);
  const [recoveryCode, setRecoveryCode] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    const unlisten: Promise<() => void>[] = [];
    api.getState().then((s) => live && setState(s));
    unlisten.push(api.onState((s) => setState(s)));
    unlisten.push(api.onNavigate((r) => navigate(r)));
    return () => {
      live = false;
      unlisten.forEach((u) => u.then((f) => f()));
    };
  }, []);

  if (!state) return null;

  const chosenServer = server ?? state.server;
  const showRecovery = (code: string) => {
    setRecoveryCode(code);
    navigate("#/recovery");
  };

  switch (route) {
    case "#/welcome":
      return <Welcome />;
    case "#/server":
      return <Server officialServer={state.officialServer} lastServer={state.server} onChosen={setServer} />;
    case "#/auth":
      return <Auth server={chosenServer} onRecovery={showRecovery} />;
    case "#/recovery":
      return recoveryCode ? <Recovery code={recoveryCode} /> : <Startup />;
    case "#/startup":
      return <Startup />;
  }

  if (!state.signedIn) return <Welcome />;

  const tab = TABS.find((t) => t.route === route) ?? TABS[0];
  return (
    <div className="shell">
      {state.connection === "updateRequired" && (
        <div className="banner" role="alert">
          Update required: this version of Porchlight is too old for the server. Install the latest version to reconnect.
        </div>
      )}
      <nav className="tabbar" role="tablist">
        {TABS.map((t) => (
          <a
            key={t.route}
            href={t.route}
            role="tab"
            aria-selected={t.route === tab.route}
            className={t.route === tab.route ? "tab active" : "tab"}
          >
            {t.label}
            {t.route === "#/add" && state.incoming.length > 0 && <span className="badge">{state.incoming.length}</span>}
          </a>
        ))}
      </nav>
      <div className="content">
        {tab.route === "#/people" && <People state={state} />}
        {tab.route === "#/add" && <Add state={state} />}
        {tab.route === "#/privacy" && <Privacy state={state} />}
        {tab.route === "#/settings" && <Settings state={state} />}
      </div>
    </div>
  );
}
