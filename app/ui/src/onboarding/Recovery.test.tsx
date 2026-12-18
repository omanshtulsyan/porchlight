import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { Recovery } from "./Recovery";

describe("Recovery", () => {
  it("keeps Continue disabled until the code is confirmed saved", async () => {
    const user = userEvent.setup();
    render(<Recovery code="ABCDE-FGHIJ-KLMNO-PQRST" />);
    expect(screen.getByText("ABCDE-FGHIJ-KLMNO-PQRST")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    await user.click(screen.getByLabelText("I saved my recovery code"));
    expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
    await user.click(screen.getByLabelText("I saved my recovery code"));
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
  });
});
