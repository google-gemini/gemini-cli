# Preview release: v0.74.0-preview.1

Released: December 15, 2026

Our preview release includes the latest, new, and experimental features. This
release may not be as stable as our [latest weekly release](latest.md).

To install the preview release:

```
npm install -g @google/gemini-cli@preview
```

## Highlights

- **Web Search Timeouts and Abort Handling**: Added execution time limits to web
  search operations and stopped retry attempts when requests are aborted or
  cancelled.
- **Container Runtime Modernization**: Updated Docker sandbox images to deploy
  the bundled CLI on a clean multi-stage Node 22 runtime for leaner containers
  and improved build efficiency.
- **Sandbox Container Hardening**: Omitted global npm and npx binaries from the
  default sandbox container image to reduce the attack surface, with documented
  opt-in configuration for workflows that require them.
- **Sandbox Image Lifecycle Management**: Added lifecycle tagging for superseded
  sandbox container images in Google Cloud Artifact Registry to notify and track
  available updates.

## What's Changed

- fix(patch): cherry-pick 35ffa2f to release/v0.74.0-preview.0-pr-30711 to patch
  version v0.74.0-preview.0 and create version 0.74.0-preview.1 by
  @gemini-cli-robot in
  [#30836](https://github.com/google-gemini/gemini-cli/pull/30836)
- fix(core): add a time limit to web search and stop retries on abort by
  @sanvisasanapuri in
  [#30415](https://github.com/google-gemini/gemini-cli/pull/30415)
- refactor(docker): ship bundled CLI on clean multi-stage Node 22 runtime by
  @DavidAPierce in
  [#30601](https://github.com/google-gemini/gemini-cli/pull/30601)
- chore(deps): update workspace dependencies and sandbox runtime pins by
  @DavidAPierce in
  [#30594](https://github.com/google-gemini/gemini-cli/pull/30594)
- chore(gcp): tag superseded sandbox images with update-available lifecycle tags
  by @DavidAPierce in
  [#30629](https://github.com/google-gemini/gemini-cli/pull/30629)
- chore(docker): omit global npm/npx from default sandbox image and document
  opt-in by @DavidAPierce in
  [#30672](https://github.com/google-gemini/gemini-cli/pull/30672)

**Full Changelog**:
https://github.com/google-gemini/gemini-cli/compare/v0.73.0-preview.2...v0.74.0-preview.1
