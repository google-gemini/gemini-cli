# Gemini CLI: read the route's own facts from the listing

- Upstream: `google-gemini/gemini-cli`, mapped at `d2d10b90`
  (packages/core/src/config/defaultModelConfigs.ts, models.ts,
  services/modelConfigService.ts, core/tokenLimits.ts).
- Deliverables: `client/check.ts` (reference client, bun/node, no dependencies) and
  `server/` (a listing item whose `describedby` carries the model-layer facts
  document `server/facts.json` inline, contract H4; an example fixture modelled on
  the pinned defaultModelConfigs/tokenLimits).
- Integration point: `modelConfigService` / `tokenLimits`, where the client's
  per-model token limits are resolved today from bundled defaults. Facts
  `limit.context`/`limit.output` would take precedence over bundled defaults and
  under explicit user settings (C4).
- Behavior: decode `describedby` data, verify size and sha256 over the exact bytes,
  read limits type-checked; any failure is a warning and the client behaves as it
  does today (C1-C5). Native listing members are untouched.
- Verification: `bun client/check.ts server/listing.json` prints
  `{"model":"gemini-2.5-pro","layer":"model","context":1048576,"output":65536}`
  with digest and size verified. Not wired into a Gemini CLI checkout; the checker
  is the contract logic the model-config resolution would call.

- Issue: https://github.com/google-gemini/gemini-cli/issues/30685
- Draft PR: https://github.com/google-gemini/gemini-cli/pull/30684
