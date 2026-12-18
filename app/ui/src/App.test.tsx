import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "./lib/api";
import type { UiState } from "./lib/types";
import { App } from "./App";

vi.mock("./lib/api");
const mocked = vi.mocked(api);

const state: UiState = {
  signedIn: true,
  server: "http://127.0.0.1:8787",
  officialServer: "http://127.0.0.1:8787",
  me: { id: "u1", username: "me", displayName: "Me" },
  connection: "online",
  own: { state: "active", app: null, paused: false, invisible: false },
  people: [],
  incoming: [],
  outgoing: [],
  blocks: [],
  defaultVisibility: "full",
  serverNowMs: 0,
};

describe("App", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    location.hash = "#/people";
    mocked.onState.mockResolvedValue(() => {});
    mocked.onNavigate.mockResolvedValue(() => {});
  });

  it("says when this version is too old for the server", async () => {
    mocked.getState.mockResolvedValue({ ...state, connection: "updateRequired" });
    render(<App />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Update required");
  });

  it("shows no update notice while connected", async () => {
    mocked.getState.mockResolvedValue(state);
    render(<App />);
    await screen.findByRole("tab", { name: /People/ });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
