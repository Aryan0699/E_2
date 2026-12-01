import { describe, expect, it } from "vitest";
import { hasEmoji, stripEmoji } from "../stripEmoji";

describe("stripEmoji", () => {
  it("removes single emoji, sequences, skin tones, flags and keycaps", () => {
    expect(stripEmoji("send 0.01 eth 🚀")).toBe("send 0.01 eth ");
    expect(stripEmoji("thanks ❤️")).toBe("thanks ");
    expect(stripEmoji("👍🏽 ok")).toBe(" ok");
    expect(stripEmoji("family 👨‍👩‍👧 hi")).toBe("family  hi");
    expect(stripEmoji("🇮🇳 India")).toBe(" India");
    expect(stripEmoji("press 1️⃣")).toBe("press 1");
  });

  it("keeps ordinary text, digits, addresses and symbols", () => {
    const text = "Send 0.5 ETH to 0xAbC123 #1 * 50% — café ≥ 2 → done";
    expect(stripEmoji(text)).toBe(text);
    expect(hasEmoji(text)).toBe(false);
    expect(hasEmoji("hi 👋")).toBe(true);
    expect(hasEmoji("hi 👋")).toBe(true);
  });
});
