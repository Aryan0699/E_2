/**
 * Emoji are not sent to the assistant: the input firewall rewrites some of them (variation selectors and
 * zero-width joiners count as hidden characters), so the composer drops them before a prompt is sent.
 *
 * Removes pictographs, skin-tone modifiers, flags (regional indicators), keycap marks, and the joiners and
 * variation selectors that glue emoji sequences together. Digits, #, * and ordinary symbols stay.
 */
// Joiners and selectors are alternatives, not class members: inside a class they read as one combined glyph.
const EMOJI = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}]|\u20E3|\u200D|\uFE0E|\uFE0F/gu;

export function stripEmoji(text: string): string {
  return text.replace(EMOJI, "");
}

export function hasEmoji(text: string): boolean {
  EMOJI.lastIndex = 0;
  const found = EMOJI.test(text);
  EMOJI.lastIndex = 0;
  return found;
}
