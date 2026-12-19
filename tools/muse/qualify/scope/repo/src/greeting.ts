import { GREETING, GUEST } from "./config.ts";

// The line at the top of the dashboard.
export function greet(name?: string): string {
  return `${GREETING}, ${name}!`;
}
