# Latest stable release: v0.74.1

Released: December 17, 2026

For most users, our latest stable release is the recommended release. Install
the latest stable version with:

```
npm install -g @google/gemini-cli
```

## Highlights

- **Web Search Timeout & Abort Handling**: Added a dedicated time limit to web
  search requests and stopped retries upon abort or cancellation, preventing
  unbounded waits and ensuring prompt control return.
- **Container Sandbox Modernization**: Upgraded the container sandbox to a clean
  multi-stage Node 22 runtime, shipping a minimal base image with actionable
  guidance and opt-in support for global package managers.
- **Workspace Environment & MCP Security**: Required HTTPS for Google credential
  provider connections and protected runtime proxy and TLS environment variables
  from workspace `.env` overrides.
- **Sandbox Image Lifecycle Management**: Added automated lifecycle tagging for
  superseded sandbox images in Google Cloud Artifact Registry to simplify image
  cleanup and update tracking.

## What's Changed

- fix(patch): cherry-pick 34a994f to release/v0.74.0-pr-30864 to patch version
  v0.74.0 and create version 0.74.1 by @gemini-cli-robot in
  [#30908](https://github.com/google-gemini/gemini-cli/pull/30908)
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
- fix(patch): cherry-pick 35ffa2f to release/v0.74.0-preview.0-pr-30711 to patch
  version v0.74.0-preview.0 and create version 0.74.0-preview.1 by
  @gemini-cli-robot in
  [#30836](https://github.com/google-gemini/gemini-cli/pull/30836)

**Full Changelog**:
https://github.com/google-gemini/gemini-cli/compare/v0.73.0...v0.74.1
