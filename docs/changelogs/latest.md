# Latest stable release: v0.73.0

Released: December 8, 2026

For most users, our latest stable release is the recommended release. Install
the latest stable version with:

```
npm install -g @google/gemini-cli
```

## Highlights

- **Extension Consent Coverage**: Expanded the installation and update consent
  flows to inspect and present all extension contents, signatures, tools, and
  hooks before applying changes.
- **MCP OAuth Origin Verification**: Enforced origin consistency and displayed
  endpoint origin information during Model Context Protocol (MCP) OAuth
  authorization flows to safeguard against origin mismatches and enhance
  transparency.
- **Shell Policy & Wrapper Inspection**: Enhanced policy validation to inspect
  shell wrapper variants and nested command substitutions, ensuring robust
  policy enforcement for wrapped shell executions.
- **ACP Session Management**: Implemented the `session/close` protocol method
  and advertised the capability in the Agent Client Protocol (ACP), enabling
  clean session teardown and resource management.
- **Platform & Environment Compatibility**: Added consistent fallback support
  for `GOOGLE_CLOUD_PROJECT_ID` across CLI and core components, and properly
  quoted IDE CLI execution paths on Windows for `cmd.exe`.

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

**Full Changelog**:
https://github.com/google-gemini/gemini-cli/compare/v0.72.1...v0.73.0
