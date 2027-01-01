# Preview release: v0.75.0-preview.1

Released: December 17, 2026

Our preview release includes the latest, new, and experimental features. This
release may not be as stable as our [latest weekly release](latest.md).

To install the preview release:

```
npm install -g @google/gemini-cli@preview
```

## Highlights

- **Subagent Diagnostics in Bug Reports**: Included bounded and sanitized
  subagent execution context in `/bug` reports to enhance diagnostics and error
  tracking for multi-agent workflows while safeguarding sensitive data.
- **Command Safety and Shell Parsing Hardening**: Strengthened command safety
  classifiers with deep base64 argument inspection, aligned shell comment and
  line-continuation parsing with bash word boundaries, and hardened policy
  checks for wrapped Git operations.
- **Workspace Security and Environment Isolation**: Prevented workspace `.env`
  files from overriding proxy and TLS environment variables, enforced HTTPS for
  Google credential providers, validated Vertex AI region formatting, and
  relocated error reports out of shared temporary directories.
- **Agent and Turn Execution Reliability**: Added support for discovering
  symlinked agent definition files, improved turn lifecycle management to
  prevent invalid stream fall-through, and enhanced background process tracking
  to surface termination signals and exit codes accurately.

## What's Changed

- fix(patch): cherry-pick 34a994f to release/v0.75.0-preview.0-pr-30864 to patch
  version v0.75.0-preview.0 and create version 0.75.0-preview.1 by
  @gemini-cli-robot in
  [#30907](https://github.com/google-gemini/gemini-cli/pull/30907)
- chore(release): bump version to 0.75.0-nightly.20261208.g47337ee16 by
  @gemini-cli-robot in
  [#30695](https://github.com/google-gemini/gemini-cli/pull/30695)
- Changelog for v0.74.0-preview.0 by @gemini-cli-robot in
  [#30693](https://github.com/google-gemini/gemini-cli/pull/30693)
- Changelog for v0.73.0 by @gemini-cli-robot in
  [#30694](https://github.com/google-gemini/gemini-cli/pull/30694)
- fix(cli): warn on unsupported SessionStart compact matcher in migrate by
  @diegogodinezr in
  [#30713](https://github.com/google-gemini/gemini-cli/pull/30713)
- fix(core,cli): require HTTPS in GoogleCredentialProvider and exclude proxy/TLS
  env vars from workspace .env loading by @DavidAPierce in
  [#30711](https://github.com/google-gemini/gemini-cli/pull/30711)
- fix(core): keep error reports out of the shared temp directory by @Neal006 in
  [#30088](https://github.com/google-gemini/gemini-cli/pull/30088)
- fix(core): preserve literal backslashes in POSIX paths during normalization by
  @DavidAPierce in
  [#30712](https://github.com/google-gemini/gemini-cli/pull/30712)
- fix(core): harden wrapped Git policy checks and Git safety classifiers by
  @diegogodinezr in
  [#30737](https://github.com/google-gemini/gemini-cli/pull/30737)
- fix(core): stop InvalidStream and hook-terminated turns from falling through
  to checkNextSpeaker by @tadipavan in
  [#30731](https://github.com/google-gemini/gemini-cli/pull/30731)
- fix(core): recognize symlinked agent markdown files by @duvanka-prasad in
  [#30722](https://github.com/google-gemini/gemini-cli/pull/30722)
- fix(core): skip unrecognized non-numeric lines in background PID parsing by
  @luisfelipe-alt in
  [#30750](https://github.com/google-gemini/gemini-cli/pull/30750)
- fix(core,cli): validate Vertex region format and workspace .env loading by
  @jvargassanchez-dot in
  [#30760](https://github.com/google-gemini/gemini-cli/pull/30760)
- fix(core): align shell comment and line-continuation parsing with bash word
  boundaries by @luisfelipe-alt in
  [#30748](https://github.com/google-gemini/gemini-cli/pull/30748)
- fix(core): show either exit code or signal in list_background_processes by
  @luisfelipe-alt in
  [#30802](https://github.com/google-gemini/gemini-cli/pull/30802)
- fix(core): validate base64 options and paths in command safety by
  @jvargassanchez-dot in
  [#30738](https://github.com/google-gemini/gemini-cli/pull/30738)
- fix(core,cli): include bounded sanitized subagent context in /bug reports by
  @ssabat94 in [#30736](https://github.com/google-gemini/gemini-cli/pull/30736)

**Full Changelog**:
https://github.com/google-gemini/gemini-cli/compare/v0.74.0-preview.1...v0.75.0-preview.1
