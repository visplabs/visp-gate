// The demo's commands, as docs/DEMO.md gives them.

/** Downloads the demo's Compose file and starts it. */
export const DEMO_START =
  'curl -fsSLO https://github.com/visplabs/visp-gate/releases/latest/download/visp-gate-demo.yml && docker compose -f visp-gate-demo.yml up';
/** Runs the demo's scripted agent, which asks for a write that waits. */
export const DEMO_AGENT =
  'docker compose -f visp-gate-demo.yml run --rm agent --follow';
/** The demo guide in the help pages. */
export const DEMO_GUIDE = '/help/demo';
