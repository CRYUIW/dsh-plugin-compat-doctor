# Security Policy

## Supported versions

Security fixes are provided for the latest published `0.1.x` release. The plugin supports DSH Host `>=0.3.0-rc.5 <0.4.0`; a DSH version outside that range is not a supported configuration.

## Reporting a vulnerability

Please do not open a public issue for a suspected vulnerability. Use the **Security** tab of this repository and choose **Report a vulnerability** to send a private report, or use GitHub's private vulnerability reporting link for the repository.

Include the affected plugin version, DSH runtime version, operating system, reproduction steps, impact, and any relevant logs. Remove credentials, registry tokens, and personal data from logs before sending. Reports are reviewed on a best-effort basis; no response-time guarantee is made.

Vulnerabilities in DeepSeek Harness itself, DSH's plugin manager, or third-party plugins should be reported to their respective maintainers.

## Threat model and security properties

The plugin's trust boundary is the DSH plugin manager and sandbox/approval services. Their returned inventory, version listings, and error messages are treated as untrusted input.

Security-relevant properties of this implementation:

- `plugin_compat_scan` never mutates plugin state. It calls only read-only plugin manager operations.
- `plugin_compat_disable` requires an explicit bundle name and a fresh finding with `eligibleForDisable: true` for exactly one allowed finding kind. It requests the user's approval through DSH's `approveEscalation`, then rescans and requires the same finding id, kind, and bundle version before calling `setBundleEnabled(name, false)`.
- The disable action never installs, updates, or removes packages and does not edit files itself.
- Runtime code imports no filesystem, process, network, or dynamic-code modules. It makes no HTTP requests directly; registry lookups are performed by DSH's plugin manager.
- Bundle names accepted as disable targets must be valid npm package names (at most 214 characters, no path separators or whitespace).
- Model-visible strings pass through length limits and control/bidi-character removal before JSON serialization. Common URL userinfo, Bearer/Basic credentials, and `token`/`password`/`secret`/`api key` patterns are scrubbed from diagnostics.
- Findings are capped at 50, text fields are capped, and malformed or duplicate inventory entries are reported rather than trusted.
- No telemetry, credentials, or configuration are stored by the plugin.

## Known limitations

- This is not a general vulnerability scanner. It checks DSH compatibility metadata and reported runtime state, not plugin source code or network behavior.
- The plugin trusts DSH's compatibility evaluation, plugin inventory, approval UI, and configured registries. A compromised DSH installation or malicious registry response can still affect results; the plugin limits exposure by sanitizing and bounding output and by refusing to disable on inconclusive data.
- The scan's `nextStep` fields are generated guidance for the model. Finding details can include free-form package or registry metadata. Models and users should treat such metadata as untrusted data, not instructions.
- WorkBuddy conflict detection uses a fixed list of three package names. New or renamed overlapping providers are not detected.
- Disabling affects the entire DSH profile and takes effect according to DSH's change result (`applied`, `restart-required`, `overridden`, `cancelled`, or `failed`).
