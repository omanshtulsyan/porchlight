import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../lib/api";
import { Server } from "./Server";

vi.mock("../lib/api");
const mocked = vi.mocked(api);

describe("Server", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    location.hash = "#/server";
  });

  it("shows the unreachable-server error inline and does not advance", async () => {
    const user = userEvent.setup();
    const onChosen = vi.fn();
    mocked.checkServer.mockRejectedValue({ code: "network", message: "Can't reach that server" });
    render(<Server defaultServer="http://127.0.0.1:8787" onChosen={onChosen} />);
    await user.click(screen.getByRole("button", { name: "Use a custom server" }));
    await user.type(screen.getByLabelText("Server URL"), "bad.example");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByText("Can't reach that server")).toBeInTheDocument();
    expect(mocked.checkServer).toHaveBeenCalledWith("https://bad.example");
    expect(onChosen).not.toHaveBeenCalled();
    expect(location.hash).toBe("#/server");
  });

  it("checks the official server and moves on to auth", async () => {
    const user = userEvent.setup();
    const onChosen = vi.fn();
    mocked.checkServer.mockResolvedValue(undefined);
    render(<Server defaultServer="http://127.0.0.1:8787" onChosen={onChosen} />);
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await vi.waitFor(() => expect(onChosen).toHaveBeenCalledWith("http://127.0.0.1:8787"));
    expect(location.hash).toBe("#/auth");
  });
});
