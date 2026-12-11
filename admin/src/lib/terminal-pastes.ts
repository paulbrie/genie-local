// Screenshots pasted into a terminal (terminals.ts saveTerminalImage writes them, the pastes route serves them, the
// terminal's link provider finds their paths in the output). Pure: terminal-pastes.test.ts.

/** Where they land: a shared temp dir, absolute paths, out of every project tree; wiped on reboot. */
export const PASTE_DIR = "/tmp/admin-terminal-pastes";

const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

/** A paste's file name as saveTerminalImage makes it: the terminal's name, the time, an image extension. */
const FILE_RE = /^[A-Za-z0-9._-]+\.(png|jpg|gif|webp)$/;

/** The MIME type of a pasted image by its (checked) file name, or null for anything that isn't one. */
export function pasteMime(file: string): string | null {
  const m = file.match(FILE_RE);
  return m && !file.includes("..") ? MIME[m[1]] : null;
}

/** The paths of pasted images in a line of terminal output: where each starts and ends, and its file name. */
export function pastePaths(text: string): { start: number; end: number; file: string }[] {
  const out: { start: number; end: number; file: string }[] = [];
  const re = /\/tmp\/admin-terminal-pastes\/([A-Za-z0-9._-]+\.(?:png|jpg|gif|webp))/g;
  for (let m = re.exec(text); m; m = re.exec(text)) out.push({ start: m.index, end: m.index + m[0].length, file: m[1] });
  return out;
}

/** The URL that opens a pasted image in the browser (the pastes route), under the admin's base path. */
export const pasteUrl = (basePath: string, file: string) => `${basePath}/api/terminals/pastes/${encodeURIComponent(file)}`;
