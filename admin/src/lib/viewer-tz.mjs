// The time zone of the person at an admin terminal, passed on to what runs in it (sp shows its clock and its logs'
// times there: tools/sp/src/tz.ts). The browser knows it and sends it with pty:start and pty:resize
// (terminal-bridge.ts); server/pty.mjs checks it and keeps it as a user option on the terminal's tmux session, where
// sp reads it. The last browser to attach wins. It is never typed into the pane and never part of a shell string.
//
// Plain Node ESM, so the browser bundle and the custom server share it.

/** The tmux user option on a terminal's session: the IANA zone of the browser last attached to it. */
export const TZ_OPTION = "@spiridus-tz";

/** The IANA name, trimmed, if Intl knows it; null for anything else (an offset, a path, a rule, unknown, not text). */
export function validZone(name) {
  if (typeof name !== "string") return null;
  const zone = name.trim();
  if (!zone || zone.length > 64 || !/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/.test(zone)) return null;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return zone;
  } catch {
    return null;
  }
}

/** This browser's (or process's) own zone, or null where it can't say. */
export function browserZone() {
  try {
    return validZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
  } catch {
    return null;
  }
}

/** The tmux command, as argv, keeping `zone` on the session `target`; null when the zone isn't one. */
export function zoneOptionArgs(target, zone) {
  const z = validZone(zone);
  return z && target ? ["set-option", "-t", target, TZ_OPTION, z] : null;
}

/**
 * For one socket: keeps the zone its browser sends on its session, running `run(argv)` only for a valid zone that
 * differs from the one it kept last (a resize sends it again each time). True when it ran.
 */
export function zoneKeeper(run) {
  let kept = null;
  return (target, zone) => {
    const args = zoneOptionArgs(target, zone);
    if (!args || args[4] === kept) return false;
    kept = args[4];
    run(args);
    return true;
  };
}
