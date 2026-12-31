// The new name's rule and the line type of the rename's lists: no imports, so the dialog (a client component) and
// project-rename-core.ts share them.

/**
 * A new project name: the folder's name. Lowercase letters, digits and dashes, starting with a letter or digit (so
 * never a dot: the scan skips those), at most 63. A subset of the chief's PROJECT_RE (/^[\w.-]{1,80}$/), which every
 * thread's `project` must also pass, and of what New project accepts.
 */
export const NEW_NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const nameProblem = (name: string): string | null =>
  NEW_NAME_RE.test(name) ? null : "A project's name is lowercase letters, digits and dashes, starting with a letter or digit (at most 63).";

/** One line of the preview or the report: what it is, and what happens to it. */
export type Line = { what: string; how: string };
