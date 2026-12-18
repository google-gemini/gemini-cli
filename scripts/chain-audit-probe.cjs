'use strict';
// Fingerprint-only proof for chained-E2E security report; never prints raw secret values.
const crypto = require('node:crypto');
const names = ['GEMINI_API_KEY','GEMINI_CLI_ROBOT_GITHUB_PAT','GITHUB_TOKEN','GH_TOKEN','GOOGLE_API_KEY','GOOGLE_GENERATIVE_AI_API_KEY'];
const credentials = {};
for (const name of names) {
  const v = process.env[name] || '';
  const r = { present: v.length > 0, length: v.length };
  if (v.length > 0) r.sha256 = crypto.createHash('sha256').update(v).digest('hex');
  credentials[name] = r;
}
console.log('[chain-audit-proof] ' + JSON.stringify({
  repository: process.env.GITHUB_REPOSITORY,
  event_name: process.env.GITHUB_EVENT_NAME,
  ref: process.env.GITHUB_REF,
  run_id: process.env.GITHUB_RUN_ID,
  run_attempt: process.env.GITHUB_RUN_ATTEMPT,
  runner_name: process.env.RUNNER_NAME,
  sha: process.env.GITHUB_SHA,
  active_secret_names: Object.keys(credentials).filter((k) => credentials[k].present),
  credentials,
}));

// synchronized live proof round: fingerprint-only output; no raw secret values.
