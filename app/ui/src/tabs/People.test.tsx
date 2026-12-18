import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../lib/api";
import type { PersonUi, UiState } from "../lib/types";
import { People } from "./People";

vi.mock("../lib/api");
const mocked = vi.mocked(api);

function person(id: string, name: string, state: "online" | "idle" | "offline", line: string): PersonUi {
  return {
    user: { id, username: name.toLowerCase(), displayName: name },
    presence: { id, username: name.toLowerCase(), displayName: name, state, app: null, appSince: null, idleSince: null, lastSeen: null },
    line,
    visibility: "full",
    isFriend: true,
  };
}

const state = (people: PersonUi[]): UiState => ({
  signedIn: true,
  server: "http://s",
  officialServer: "http://s",
  me: { id: "me", username: "me", displayName: "Me" },
  connection: "online",
  own: { state: "active", app: null, paused: false, invisible: false },
  people,
  incoming: [],
  outgoing: [],
  blocks: [],
  defaultVisibility: "full",
  serverNowMs: 0,
});

describe("People", () => {
  beforeEach(() => vi.clearAllMocks());

  it("lists online people before offline ones with their status line", () => {
    render(<People state={state([person("2", "Sam", "offline", "3h ago"), person("1", "Rahul", "online", "VS Code · 2h")])} />);
    const names = screen.getAllByText(/Rahul|Sam/).map((n) => n.textContent);
    expect(names).toEqual(["Rahul", "Sam"]);
    expect(screen.getByText("VS Code · 2h")).toBeInTheDocument();
  });

  it("sets visibility, removes and blocks from the row menu", async () => {
    const user = userEvent.setup();
    render(<People state={state([person("1", "Rahul", "online", "VS Code · 2h")])} />);
    await user.click(screen.getByRole("button", { name: "Actions for Rahul" }));
    await user.click(screen.getByRole("menuitemradio", { name: "Status only" }));
    expect(mocked.setVisibility).toHaveBeenCalledWith("1", "status");
    await user.click(screen.getByRole("button", { name: "Actions for Rahul" }));
    await user.click(screen.getByRole("menuitem", { name: "Remove friend" }));
    expect(mocked.removeFriend).toHaveBeenCalledWith("1");
    await user.click(screen.getByRole("button", { name: "Actions for Rahul" }));
    await user.click(screen.getByRole("menuitem", { name: "Block" }));
    expect(mocked.blockUser).toHaveBeenCalledWith("1");
  });
});
