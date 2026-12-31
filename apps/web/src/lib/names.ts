export const MAX_NAME_LENGTH = 100;

// Control characters, and invisible ones that reorder text, break lines or take
// no space, which could make one name look like another. The joiners in emoji
// and Persian (U+200C, U+200D) aren't among them.
const HIDDEN = /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}\u200b\u2060\ufeff]/u;

/** Not for showing: control characters, invisible ones, or half of a character. */
export const hasHidden = (text: string) => HIDDEN.test(text) || !text.isWellFormed();

/** Someone's name from GitHub, made safe to show next to others. Their login if nothing is left. */
export function displayName(name: string | null, login: string): string {
  const shown = [...(name ?? "").toWellFormed()]
    .filter((char) => !hasHidden(char))
    .slice(0, MAX_NAME_LENGTH)
    .join("")
    .trim();
  return shown || login;
}
