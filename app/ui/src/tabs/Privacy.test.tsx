import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../lib/api";
import type { LocalSettings, UiState } from "../lib/types";
import { Privacy } from "./Privacy";

vi.mock("../lib/api");
const mocked = vi.mocked(api);

const settings: LocalSettings = {
  serverUrl: "http://127.0.0.1:8787",
  deviceId: "d",
  idleThresholdSecs: 300,
  exclusions: ["Mail"],
  neverIdle: ["VLC"],
  nameOverrides: {},
  recentApps: ["Spotify", "Slack"],
  paused: false,
};

const state: UiState = {
  signedIn: true,
  server: "http://127.0.0.1:8787",
  officialServer: "http://127.0.0.1:8787",
  me: { id: "u1", username: "me", displayName: "Me" },
  connection: "online",
  own: { state: "active", app: "Code", paused: false, invisible: false },
  people: [],
  incoming: [],
  outgoing: [],
  blocks: [{ id: "u9", username: "spammer", displayName: "Spammer" }],
  defaultVisibility: "full",
  serverNowMs: 0,
};

describe("Privacy", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocked.getLocalSettings.mockResolvedValue(settings);
    mocked.updateLocalSettings.mockImplementation(async (p) => ({ ...settings, ...p }));
  });

  it("shows the live sharing state, not the settings fetched on mount", async () => {
    // paused from the tray: the state says paused while the settings fetched earlier say not
    const paused: UiState = { ...state, own: { ...state.own, paused: true } };
    const { rerender } = render(<Privacy state={paused} />);
    const sw = await screen.findByRole("switch", { name: /Share what I'm using/ });
    expect(sw).not.toBeChecked();
    rerender(<Privacy state={state} />); // resumed from the tray
    expect(screen.getByRole("switch", { name: /Share what I'm using/ })).toBeChecked();
  });

  it("adds an exclusion with the full new list", async () => {
    const user = userEvent.setup();
    mocked.updateLocalSettings.mockResolvedValue({ ...settings, exclusions: ["Spotify"] });
    // start from an empty exclusion list, as in the plan's example
    mocked.getLocalSettings.mockResolvedValue({ ...settings, exclusions: [] });
    render(<Privacy state={state} />);
    await screen.findByText("Recent apps");
    await user.type(screen.getByLabelText("Add an app"), "Spotify");
    await user.keyboard("{Enter}");
    expect(mocked.updateLocalSettings).toHaveBeenCalledWith({ exclusions: ["Spotify"] });
  });

  it("appends to an existing exclusion list", async () => {
    const user = userEvent.setup();
    render(<Privacy state={state} />);
    await screen.findByText("Mail");
    await user.type(screen.getByLabelText("Add an app"), "Spotify");
    await user.keyboard("{Enter}");
    expect(mocked.updateLocalSettings).toHaveBeenCalledWith({ exclusions: ["Mail", "Spotify"] });
  });

  it("removes an exclusion chip", async () => {
    const user = userEvent.setup();
    render(<Privacy state={state} />);
    await user.click(await screen.findByRole("button", { name: "Remove Mail" }));
    expect(mocked.updateLocalSettings).toHaveBeenCalledWith({ exclusions: [] });
  });

  it("sets idle threshold in seconds from minutes, clamped to 1-60", async () => {
    const user = userEvent.setup();
    render(<Privacy state={state} />);
    const input = await screen.findByLabelText("Idle after (minutes)");
    await user.clear(input);
    await user.type(input, "10");
    await user.tab();
    expect(mocked.updateLocalSettings).toHaveBeenLastCalledWith({ idleThresholdSecs: 600 });
    await user.clear(input);
    await user.type(input, "99");
    await user.tab();
    expect(mocked.updateLocalSettings).toHaveBeenLastCalledWith({ idleThresholdSecs: 3600 });
  });

  it("share toggle writes the inverse into paused", async () => {
    const user = userEvent.setup();
    render(<Privacy state={state} />);
    await user.click(await screen.findByLabelText("Share what I'm using"));
    expect(mocked.updateLocalSettings).toHaveBeenCalledWith({ paused: true });
  });

  it("invisible toggle and unblock call their commands", async () => {
    const user = userEvent.setup();
    render(<Privacy state={state} />);
    await user.click(await screen.findByLabelText("Invisible"));
    expect(mocked.setInvisible).toHaveBeenCalledWith(true);
    await user.click(screen.getByRole("button", { name: "Unblock spammer" }));
    expect(mocked.unblockUser).toHaveBeenCalledWith("u9");
  });

  it("picks a recent app and clears recents", async () => {
    const user = userEvent.setup();
    render(<Privacy state={state} />);
    await user.click(await screen.findByRole("button", { name: "Exclude Spotify" }));
    expect(mocked.updateLocalSettings).toHaveBeenCalledWith({ exclusions: ["Mail", "Spotify"] });
    await user.click(screen.getByRole("button", { name: "Clear recent apps" }));
    expect(mocked.clearRecentApps).toHaveBeenCalled();
  });

  it("changes the default visibility", async () => {
    const user = userEvent.setup();
    render(<Privacy state={state} />);
    await user.selectOptions(await screen.findByLabelText("Default visibility for new people"), "status");
    expect(mocked.setDefaultVisibility).toHaveBeenCalledWith("status");
  });
});
