// deepsec as the review before push runs it (admin/scripts/review-hook.mjs): Claude Code's agent, on the box's own
// `claude` login (the local route: no API key, no gateway), in direct mode on a push's changed files. Each project is
// declared by the hook itself (--project-id, --root); its data is under REVIEW_DIR/deepsec (DEEPSEC_DATA_ROOT).
export default {
  ai: { mode: "local", provider: "local" },
  defaultAgent: "claude",
  projects: [],
};
