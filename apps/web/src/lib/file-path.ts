import { hasHidden } from "./names.ts";

/** In UTF-8 bytes: the most a name may have on Linux and macOS. */
export const MAX_FILE_NAME_BYTES = 255;
/** In UTF-8 bytes. A design choice: macOS refuses longer ones. */
export const MAX_FILE_PATH_BYTES = 1024;

export type PathProblem =
  | "empty"
  | "too long"
  | "hidden character"
  | "not allowed character"
  | "not a name"
  | "reserved name";

export type CheckedPath =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly problem: PathProblem };

// Windows refuses these in a name. A backslash separates folders there, and a colon names a drive.
const FORBIDDEN = /[<>:"|?*\\]/;
// Windows opens a device for these, whatever the extension.
const DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[0-9¹²³])\s*(\.|$)/i;
// Git runs commands named in here when someone works in the unpacked folder.
// `git~1` is the short name Windows gives it, and older Mac disks ignore the joiners.
const isGit = (name: string) => /^(\.git|git~1)$/i.test(name.replace(/[\u200c\u200d]/g, ""));

const bytes = (text: string) => new TextEncoder().encode(text).length;

/**
 * Checks the path of a file or folder in a project, such as `src/main.ts`.
 *
 * A path that passes stays inside the project when it's unpacked on Windows,
 * macOS or Linux. Call it when someone types a path, and again on every path
 * read from a shared document: other people's browsers write those, so nothing
 * has checked them. It doesn't make a path safe to put in HTML; React does that.
 *
 * Use the path it returns. Accented letters have two encodings that look the
 * same, and it picks one (NFC), so that they can't be two files.
 */
export function checkFilePath(input: string): CheckedPath {
  const refuse = (problem: PathProblem): CheckedPath => ({ ok: false, problem });
  // First, so that nothing below works on a huge string. No character is under a byte.
  if (input.length > MAX_FILE_PATH_BYTES) return refuse("too long");
  if (input === "") return refuse("empty");
  if (hasHidden(input)) return refuse("hidden character");
  const path = input.normalize("NFC");
  if (bytes(path) > MAX_FILE_PATH_BYTES) return refuse("too long");
  if (FORBIDDEN.test(path)) return refuse("not allowed character");
  for (const name of path.split("/")) {
    if (bytes(name) > MAX_FILE_NAME_BYTES) return refuse("too long");
    // Empty means it starts or ends with a slash, or has two together. Windows
    // drops dots and spaces at the end, which covers `.` and `..` as well.
    if (name === "" || /^\s|[\s.]$/u.test(name)) return refuse("not a name");
    if (DEVICE.test(name) || isGit(name)) return refuse("reserved name");
  }
  return { ok: true, path };
}
