# Preview release: v0.73.0-preview.2

Released: December 02, 2026

Our preview release includes the latest, new, and experimental features. This
release may not be as stable as our [latest weekly release](latest.md).

To install the preview release:

```
npm install -g @google/gemini-cli@preview
```

## Highlights

- **Security and Policy Safeguards**: Integrated linear-time regular expression
  evaluation with `re2js` for policy argument patterns, required user consent
  for shell commands with unresolved variable expansion, matched top-level
  command arguments against prefix and regex rules, and skipped system MCP
  servers with insecure command permissions.
- **Session Continuity and Terminal Previews**: Preserved Unicode prompts and
  stripped ANSI escape fragments in session previews, retained selected git
  worktrees across authentication restarts, ensured workspace directories are
  restored only after resuming chat succeeds, and preserved interrupted turn
  placeholders during tool execution.
- **Model Listing and Timeout Management**: Dynamically scaled HTTP body
  timeouts when request timeouts exceed the default 300 seconds, reported
  accurate output token limits in the models list, deduplicated options and
  initialized authentication capabilities, and scoped foreground retry status to
  the active main prompt and model policy.
- **IDE Companion and Environment Detection**: Isolated IDE discovery files in
  per-user directories with atomic port file writes, detected local git clones
  from the CLI path rather than the current working directory, and honored
  default values in `${VAR:-default}` expansions when variables are set but
  empty.

## What's Changed

- Changelog for v0.71.0 by @gemini-cli-robot in
  [#30426](https://github.com/google-gemini/gemini-cli/pull/30426)
- chore(release): bump version to 0.73.0-nightly.20261123.gaafdfdfb5 by
  @gemini-cli-robot in
  [#30428](https://github.com/google-gemini/gemini-cli/pull/30428)
- fix(core): quote IDE CLI command path on Windows for cmd.exe by
  @urielefrenvirtusa in
  [#30390](https://github.com/google-gemini/gemini-cli/pull/30390)
- fix(core): normalize hook command names with leading environment variable
  assignments by @jesussamuel-byte in
  [#30448](https://github.com/google-gemini/gemini-cli/pull/30448)
- fix(core): inspect shell wrapper variants for command substitution and policy
  checks by @duvanka-prasad in
  [#30451](https://github.com/google-gemini/gemini-cli/pull/30451)
- fix(cli): cover all extension content in install and update consent by
  @luisfelipe-alt in
  [#30441](https://github.com/google-gemini/gemini-cli/pull/30441)
- fix(core): enforce origin consistency and display endpoint origin in MCP OAuth
  flow by @jvargassanchez-dot in
  [#30454](https://github.com/google-gemini/gemini-cli/pull/30454)
- fix(core,cli): consistently support GOOGLE_CLOUD_PROJECT_ID fallback by
  @azarmajd in [#30493](https://github.com/google-gemini/gemini-cli/pull/30493)
- fix(acp): implement session/close and advertise capability by
  @urielefrenvirtusa in
  [#30568](https://github.com/google-gemini/gemini-cli/pull/30568)
- Changelog for v0.69.0-preview.0 by @gemini-cli-robot in
  [#30222](https://github.com/google-gemini/gemini-cli/pull/30222)
- Changelog for v0.68.0 by @gemini-cli-robot in
  [#30224](https://github.com/google-gemini/gemini-cli/pull/30224)
- chore(release): bump version to 0.70.0-nightly.20261110.g1603e9bab by
  @gemini-cli-robot in
  [#30223](https://github.com/google-gemini/gemini-cli/pull/30223)
- test(cli): remove redundant lowercase restart test in
  AdminSettingsChangedDialog by @luisfelipe-alt in
  [#30221](https://github.com/google-gemini/gemini-cli/pull/30221)
- fix(cli): preserve Unicode prompts and strip ANSI fragments in session
  previews (#29915) by @urielefrenvirtusa in
  [#30220](https://github.com/google-gemini/gemini-cli/pull/30220)
- fix(cli): preserve selected worktree across authentication restarts (#30078)
  by @duvanka-prasad in
  [#30176](https://github.com/google-gemini/gemini-cli/pull/30176)
- fix(core): preserve interrupted placeholder after empty model responses to
  tool turns by @tadipavan in
  [#30228](https://github.com/google-gemini/gemini-cli/pull/30228)
- fix(cli): apply default in ${VAR:-default} when variable is set but empty by
  @urielefrenvirtusa in
  [#30250](https://github.com/google-gemini/gemini-cli/pull/30250)
- fix(core): scale undici bodyTimeout when request timeout exceeds 300s default
  by @tadipavan in
  [#30258](https://github.com/google-gemini/gemini-cli/pull/30258)
- fix(core,cli): report accurate output token limits in models list by
  @tadipavan in [#30253](https://github.com/google-gemini/gemini-cli/pull/30253)
- fix(cli): restore workspace directories only after resumeChat succeeds by
  @urielefrenvirtusa in
  [#30259](https://github.com/google-gemini/gemini-cli/pull/30259)
- fix(core,cli): scope foreground retry status to active main prompt and current
  model policy by @tadipavan in
  [#30266](https://github.com/google-gemini/gemini-cli/pull/30266)
- fix(cli): initialize auth capabilities and deduplicate options when listing
  models by @tadipavan in
  [#30271](https://github.com/google-gemini/gemini-cli/pull/30271)
- fix(cli): skip system MCP servers with insecure command permissions by
  @elberthc-byte in
  [#30283](https://github.com/google-gemini/gemini-cli/pull/30283)
- refactor(core): use re2js for linear-time policy argsPattern evaluation by
  @diegogodinezr in
  [#30282](https://github.com/google-gemini/gemini-cli/pull/30282)
- chore(deps): update workspace dependencies and sandbox runtime packages by
  @DavidAPierce in
  [#30321](https://github.com/google-gemini/gemini-cli/pull/30321)
- fix(cli): disclose canonical link path and default consent prompt to no by
  @jvargassanchez-dot in
  [#30289](https://github.com/google-gemini/gemini-cli/pull/30289)
- fix(cli): detect local git clone from CLI path instead of cwd by @tadipavan in
  [#30315](https://github.com/google-gemini/gemini-cli/pull/30315)
- fix(ide): use per-user discovery directory and atomic port file writes by
  @villahernandez-coder in
  [#30340](https://github.com/google-gemini/gemini-cli/pull/30340)
- ci: pre-pull triage image and clear Docker login in dedup workflows by
  @diegogodinezr in
  [#30342](https://github.com/google-gemini/gemini-cli/pull/30342)
- fix(core): keep ASK_USER for shell commands with unresolved expansion by
  @luisfelipe-alt in
  [#30338](https://github.com/google-gemini/gemini-cli/pull/30338)
- fix(core): match commandPrefix and commandRegex rules against the top-level
  command argument by @luisfelipe-alt in
  [#30355](https://github.com/google-gemini/gemini-cli/pull/30355)
- chore(deps): adjust workspace dependency pins and update simple-git by
  @DavidAPierce in
  [#30356](https://github.com/google-gemini/gemini-cli/pull/30356)

**Full Changelog**:
https://github.com/google-gemini/gemini-cli/compare/v0.69.0-preview.0...v0.73.0-preview.2
