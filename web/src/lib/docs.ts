/**
 * The documents the console publishes under /docs (scripts/sync-docs.mjs), in
 * reading order. The title is the document's own first heading; a unit test
 * (tests/docs-list.test.ts) keeps this list and public/docs the same.
 */
export const DOCS = [
  {
    name: 'demo',
    title: 'Demo',
    summary: 'Start the gateway, a demo database and an agent in one command.',
  },
  {
    name: 'architecture',
    title: 'Architecture',
    summary: 'How a statement goes from a person or an agent to the database.',
  },
  {
    name: 'security-model',
    title: 'Security model',
    summary: 'What the gateway guarantees, how, and where its limits are.',
  },
  {
    name: 'threat-model',
    title: 'Threat model',
    summary: 'Who can attack a deployment, and what the gateway does about it.',
  },
  {
    name: 'deployment',
    title: 'Deployment and operations',
    summary: 'Run, configure, back up and upgrade the gateway.',
  },
  {
    name: 'discovery',
    title: 'AWS discovery',
    summary: 'Find RDS and Aurora databases and import them.',
  },
  {
    name: 'api',
    title: 'HTTP API contract (v1)',
    summary: 'Every endpoint the console and agents use.',
  },
  {
    name: 'development',
    title: 'Development',
    summary: 'Run the console in mock mode, build and test.',
  },
] as const;
