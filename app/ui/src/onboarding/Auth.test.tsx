import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../lib/api";
import { Auth } from "./Auth";

vi.mock("../lib/api");
const mocked = vi.mocked(api);

async function fill(user: ReturnType<typeof userEvent.setup>, label: string, value: string) {
  await user.type(screen.getByLabelText(label), value);
}

describe("Auth", () => {
  beforeEach(() => vi.clearAllMocks());

  it("shows a CmdError message inline when sign up fails", async () => {
    const user = userEvent.setup();
    mocked.signUp.mockRejectedValue({ code: "username_taken", message: "That username is taken" });
    render(<Auth server="http://127.0.0.1:8787" onRecovery={() => {}} />);
    await fill(user, "Username", "rahul");
    await fill(user, "Password", "long-enough-pw");
    await user.click(screen.getByRole("button", { name: "Create account" }));
    expect(await screen.findByText("That username is taken")).toBeInTheDocument();
    expect(mocked.signUp).toHaveBeenCalledWith("http://127.0.0.1:8787", "rahul", "long-enough-pw");
  });

  it("rejects a short password before calling the server", async () => {
    const user = userEvent.setup();
    render(<Auth server="http://127.0.0.1:8787" onRecovery={() => {}} />);
    await fill(user, "Username", "rahul");
    await fill(user, "Password", "short");
    await user.click(screen.getByRole("button", { name: "Create account" }));
    expect(await screen.findByText("Password must be at least 10 characters")).toBeInTheDocument();
    expect(mocked.signUp).not.toHaveBeenCalled();
  });

  it("hands the recovery code on after a successful sign up", async () => {
    const user = userEvent.setup();
    const onRecovery = vi.fn();
    mocked.signUp.mockResolvedValue({ recoveryCode: "AAAAA-BBBBB-CCCCC-DDDDD" });
    render(<Auth server="http://127.0.0.1:8787" onRecovery={onRecovery} />);
    await fill(user, "Username", "rahul");
    await fill(user, "Password", "long-enough-pw");
    await user.click(screen.getByRole("button", { name: "Create account" }));
    await vi.waitFor(() => expect(onRecovery).toHaveBeenCalledWith("AAAAA-BBBBB-CCCCC-DDDDD"));
  });

  it("logs in on the Log in tab", async () => {
    const user = userEvent.setup();
    mocked.logIn.mockResolvedValue(undefined);
    render(<Auth server="http://s" onRecovery={() => {}} />);
    await user.click(screen.getByRole("tab", { name: "Log in" }));
    await fill(user, "Username", "Rahul");
    await fill(user, "Password", "long-enough-pw");
    await user.click(screen.getByRole("button", { name: "Log in" }));
    await vi.waitFor(() => expect(mocked.logIn).toHaveBeenCalledWith("http://s", "Rahul", "long-enough-pw"));
  });

  it("recovers an account with the recovery code", async () => {
    const user = userEvent.setup();
    const onRecovery = vi.fn();
    mocked.recover.mockResolvedValue({ recoveryCode: "NEW-CODE" });
    render(<Auth server="http://s" onRecovery={onRecovery} />);
    await user.click(screen.getByRole("tab", { name: "Log in" }));
    await user.click(screen.getByRole("button", { name: "Forgot password?" }));
    await fill(user, "Username", "rahul");
    await fill(user, "Recovery code", "OLD-CODE");
    await fill(user, "New password", "another-long-pw");
    await user.click(screen.getByRole("button", { name: "Reset password" }));
    await vi.waitFor(() => expect(mocked.recover).toHaveBeenCalledWith("http://s", "rahul", "OLD-CODE", "another-long-pw"));
    await vi.waitFor(() => expect(onRecovery).toHaveBeenCalledWith("NEW-CODE"));
  });
});
