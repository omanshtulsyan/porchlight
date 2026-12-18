import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../lib/api";
import type { UiState } from "../lib/types";
import { Add } from "./Add";

vi.mock("../lib/api");
const mocked = vi.mocked(api);

const state: UiState = {
  signedIn: true,
  server: "http://s",
  officialServer: "http://s",
  me: { id: "me", username: "me", displayName: "Me" },
  connection: "online",
  own: { state: "active", app: null, paused: false, invisible: false },
  people: [],
  incoming: [{ id: "r1", user: { id: "u2", username: "aditi", displayName: "Aditi" }, createdAt: 1 }],
  outgoing: [{ id: "r2", user: { id: "u3", username: "sam", displayName: "Sam" }, createdAt: 2 }],
  blocks: [],
  defaultVisibility: "full",
  serverNowMs: 0,
};

describe("Add", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ["sent", "Request sent"],
    ["accepted", "You're now friends"],
  ])("reports a %s friend request", async (status, text) => {
    const user = userEvent.setup();
    mocked.sendFriendRequest.mockResolvedValue({ status });
    render(<Add state={state} />);
    await user.type(screen.getByLabelText("Username"), "Rahul");
    await user.click(screen.getByRole("button", { name: "Send request" }));
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(mocked.sendFriendRequest).toHaveBeenCalledWith("Rahul");
  });

  it("shows the server error inline", async () => {
    const user = userEvent.setup();
    mocked.sendFriendRequest.mockRejectedValue({ code: "not_found", message: "No such user" });
    render(<Add state={state} />);
    await user.type(screen.getByLabelText("Username"), "nobody");
    await user.click(screen.getByRole("button", { name: "Send request" }));
    expect(await screen.findByText("No such user")).toBeInTheDocument();
  });

  it("accepts and declines incoming requests; outgoing ones are pending", async () => {
    const user = userEvent.setup();
    render(<Add state={state} />);
    await user.click(screen.getByRole("button", { name: "Accept aditi" }));
    expect(mocked.acceptRequest).toHaveBeenCalledWith("r1");
    await user.click(screen.getByRole("button", { name: "Decline aditi" }));
    expect(mocked.declineRequest).toHaveBeenCalledWith("r1");
    expect(screen.getByText("Pending")).toBeInTheDocument();
  });
});
