import { describe, expect, it } from "vitest";
import { copyMessageText } from "../copyMessage";

describe("copyMessageText", () => {
  it("copies every displayed part of a reply in order", () => {
    expect(copyMessageText({
      id: "reply",
      role: "assistant",
      timestamp: "2026-12-03T00:00:00Z",
      content: [
        { kind: "warning", text: "Check the destination." },
        { kind: "text", text: "The transfer is ready." },
        { kind: "result", success: true, text: "Submitted", hash: "0x123" },
      ],
    })).toBe("Security notice\nCheck the destination.\n\nThe transfer is ready.\n\nSubmitted\n0x123");
  });
});
