import { useEffect, useState } from "react";
import * as api from "../lib/api";
import type { LocalSettings, LocalSettingsPatch, UiState, Visibility } from "../lib/types";
import { Card, ChipList, ErrorLine, Toggle, useAction } from "../components";

const clampMinutes = (n: number) => Math.min(60, Math.max(1, Math.round(n)));

export function Privacy({ state }: { state: UiState }) {
  const [settings, setSettings] = useState<LocalSettings | null>(null);
  const [minutes, setMinutes] = useState("5");
  const { error, run } = useAction();

  useEffect(() => {
    let live = true;
    api.getLocalSettings().then((s) => {
      if (!live) return;
      setSettings(s);
      setMinutes(String(Math.round(s.idleThresholdSecs / 60)));
    });
    return () => {
      live = false;
    };
  }, []);

  if (!settings) return null;

  const update = (patch: LocalSettingsPatch) =>
    run(async () => {
      const next = await api.updateLocalSettings(patch);
      setSettings(next);
      setMinutes(String(Math.round(next.idleThresholdSecs / 60)));
    });

  const commitMinutes = () => {
    const n = Number(minutes);
    if (!Number.isFinite(n) || minutes.trim() === "") {
      setMinutes(String(Math.round(settings.idleThresholdSecs / 60)));
      return;
    }
    const secs = clampMinutes(n) * 60;
    setMinutes(String(secs / 60));
    if (secs !== settings.idleThresholdSecs) void update({ idleThresholdSecs: secs });
  };

  const clearRecent = () =>
    run(async () => {
      await api.clearRecentApps();
      setSettings({ ...settings, recentApps: [] });
    });

  const excluded = new Set(settings.exclusions.map((e) => e.toLowerCase()));
  const recentChoices = settings.recentApps.filter((a) => !excluded.has(a.toLowerCase()));

  return (
    <>
      <ErrorLine message={error} />
      <Card>
        <Toggle
          label="Invisible"
          hint="Everyone sees you as offline."
          checked={state.own.invisible}
          onChange={(on) => run(() => api.setInvisible(on))}
        />
        <Toggle
          label="Share what I'm using"
          hint="Off pauses sharing your app and status."
          checked={!state.own.paused}
          onChange={(share) => update({ paused: !share })}
        />
      </Card>
      <Card title="App exclusions">
        <p className="hint">Friends never see these apps; you appear as active instead.</p>
        <ChipList
          items={settings.exclusions}
          addLabel="Add an app"
          onChange={(exclusions) => update({ exclusions })}
        />
        <div className="recent-head">
          <h3>Recent apps</h3>
          <button className="link" onClick={clearRecent}>
            Clear recent apps
          </button>
        </div>
        {recentChoices.length === 0 ? (
          <p className="hint">Apps you use will show up here.</p>
        ) : (
          <ul className="chips">
            {recentChoices.map((name) => (
              <li key={name}>
                <button
                  className="chip chip-add"
                  aria-label={`Exclude ${name}`}
                  onClick={() => update({ exclusions: [...settings.exclusions, name] })}
                >
                  + {name}
                </button>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card title="Never go idle in">
        <p className="hint">Watching or playing here won't flip you to idle.</p>
        <ChipList items={settings.neverIdle} addLabel="Add an app to never go idle in" onChange={(neverIdle) => update({ neverIdle })} />
      </Card>
      <Card>
        <label className="field">
          Idle after (minutes)
          <input
            type="number"
            min={1}
            max={60}
            value={minutes}
            onChange={(e) => setMinutes(e.target.value)}
            onBlur={commitMinutes}
            onKeyDown={(e) => e.key === "Enter" && commitMinutes()}
          />
        </label>
        <label className="field">
          Default visibility for new people
          <select
            value={state.defaultVisibility === "hidden" ? "full" : state.defaultVisibility}
            onChange={(e) => run(() => api.setDefaultVisibility(e.target.value as Visibility))}
          >
            <option value="full">Full</option>
            <option value="status">Status only</option>
          </select>
        </label>
      </Card>
      <Card title="Blocked users">
        {state.blocks.length === 0 ? (
          <p className="hint">No one is blocked.</p>
        ) : (
          <ul className="rows">
            {state.blocks.map((u) => (
              <li key={u.id} className="row">
                <span className="row-main">
                  <span className="row-name">{u.displayName || u.username}</span>
                  <span className="row-line">@{u.username}</span>
                </span>
                <button aria-label={`Unblock ${u.username}`} onClick={() => run(() => api.unblockUser(u.id))}>
                  Unblock
                </button>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}
