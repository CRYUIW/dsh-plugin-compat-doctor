# Plugin Compat Doctor

Diagnose broken plugin compatibility in the current DeepSeek Harness profile. The scan is read-only; the only state-changing action is disabling one previously scanned and user-approved bundle.

## Tools

- `plugin_compat_scan` — read-only JSON report of enabled incompatible bundles, load failures, failed runtime plugin entries, registry availability, and overlapping WorkBuddy providers.
- `plugin_compat_disable` — disable one bundle whose fresh scan finding is marked `eligibleForDisable`. Requires the user's approval through DSH sandbox escalation and never installs, removes, or updates packages.

## Safe by default

The scan never changes plugin state. A newer release that is compatible is recommended instead of disabling. If the version listing is truncated, malformed, failed, or inconclusive, the bundle is not marked eligible for disabling. Before disabling, the tool asks for approval and rescans; the finding must match exactly. A successful disable only sets the bundle's enabled flag to false and leaves the package installed.

## Requirements

DSH Host `>=0.3.0-rc.5 <0.4.0` and the host services `tools`, `pluginManager`, and `sandboxPolicy`. No configuration is needed. The tool applies to the current profile only; changes affect every session using that profile.

## Documentation

See the repository README for finding types, version-selection rules, limitations, installation, and the security model. Security reports should follow `SECURITY.md`.
