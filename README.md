# dsh-plugin-compat-doctor

Plugin Compat Doctor is a host-only plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH). It diagnoses broken plugin state in the current profile and, only after a separate DSH approval prompt, can disable a plugin bundle that has no newer release compatible with the running DSH.

It is deliberately narrow: it does not install, update, remove, edit files, change settings, or override compatibility requirements.

## What it checks

`plugin_compat_scan` is read-only. It inspects the current profile through DSH's plugin manager and reports:

- enabled bundles whose DSH compatibility requirement is not met;
- bundles that are enabled but failed to load;
- enabled plugin entries whose runtime fiber is in the `failed` phase;
- incompatible registry bundles for which no newer compatible release is visible;
- multiple enabled WorkBuddy provider bundles from the known provider set (`dsh-workbuddy-bridge`, `dsh-connect-workbuddy`, `dsh-go-workbuddy`), because these packages register overlapping host routes.

The result is JSON with `schemaVersion: 1`, a `summary`, bounded `findings`, and `warnings`. Every finding includes the guidance field `nextStep` and a boolean `eligibleForDisable`. That boolean only says whether the disable tool may accept the bundle after a fresh scan; it is **not** user consent.

### Finding kinds

| Kind | Meaning | Can become `eligibleForDisable`? |
| --- | --- | --- |
| `no-compatible-release` | No compatible newer release is visible in a complete, valid version listing, and DSH reported compatibility requirements for the bundle. | Yes, only for a non-official, profile-managed registry bundle with a safe package name that is not read-only. |
| `update-available` | A newer release compatible with the running DSH was found. | No |
| `update-manual` | A newer release exists, but it is not declared as a DSH plugin bundle. | No |
| `lookup-failed` | The registry lookup was refused or threw. | No |
| `lookup-inconclusive` | The version response was invalid, malformed, truncated (`omitted > 0`), or pointed at the installed version. | No |
| `incompatible-bundle` | Incompatible, but it is not safe to resolve via this tool's version lookup. | No |
| `bundle-load-failed` | Enabled bundle failed to load for a reason other than incompatibility. | No |
| `plugin-runtime-failed` | An enabled plugin entry's fiber phase is `failed`. | No |
| `workbuddy-conflict` | Two or more known WorkBuddy providers are enabled without reported bundle errors. | Yes, for a profile-managed provider with a safe package name that is not official and not read-only. |

### How a compatible release is chosen

For an enabled, incompatible, registry-managed bundle, the scan asks DSH's plugin manager for newer versions and their DSH compatibility, using DSH's configured registry. It then:

1. prefers a compatible release declared as a DSH plugin bundle, preferring the `latest` dist-tag, then the newest stable row, then a compatible prerelease with an explicit warning;
2. recommends a compatible non-bundle release only for a manual warning, and never as a disable reason while a compatible bundle exists;
3. refuses to infer "no compatible release" when the listing is malformed, omitted older versions (`omitted > 0`), pointed at the installed version, or did not report DSH requirements.

This means a newer incompatible `latest` release does not hide an older compatible release in the same listing.

## Safety model

- **Scan never changes anything.** `plugin_compat_scan` calls only `listBundles`, `listPlugins`, and, for eligible incompatible bundles, `listVersions`.
- **Disable is a separate action.** `plugin_compat_disable` requires one exact bundle name, runs a fresh scan, accepts only a single `no-compatible-release` or `workbuddy-conflict` finding marked `eligibleForDisable`, and asks for the user's sandbox escalation approval through DSH before changing anything.
- **Approval is not a blank cheque.** After approval it runs the scan again and requires the same finding id, kind, and bundle version. Only then does it call DSH's `setBundleEnabled(name, false)`.
- **State change is minimal.** The tool only sets the bundle's enabled flag to false. It never installs, removes, or updates a package, and the package stays installed so it can be re-enabled later.
- **No direct host access.** The runtime code has no filesystem, process, or network imports. Registry access is delegated to DSH's plugin manager; output text from manager errors and metadata is length-bounded, stripped of control and bidi characters, and stripped of common credential patterns.
- **Honest result reporting.** The returned JSON preserves DSH's authoritative `application` field and does not claim the bundle was disabled unless the manager reports that it is disabled. A failed or malformed result explains what is uncertain.

The plugin runs in one DSH profile. Disabling a bundle affects every session using that profile.

## Requirements

- DSH Host runtime `>=0.3.0-rc.5 <0.4.0` (the tested service contract; other versions are not supported by this release).
- Node.js `>=20` in the DSH Host runtime.
- DSH services `tools`, `pluginManager`, and `sandboxPolicy`, which are present in supported DSH profiles.

The manifest declares DSH compatibility in `engines.dsh`. DSH blocks installation or activation when this requirement is not met.

## Install

### From an npm release

Once this package is published, use DSH's plugin manager (`install_bundle`) or the Plugins page's add-plugin control with the target:

```text
dsh-plugin-compat-doctor
```

### From a local checkout

Install the repository directory itself as a plugin bundle using DSH's plugin manager (`install_bundle`) or the Plugins page's add-plugin control, pointing at the absolute path of this repository. Let DSH update the profile; do not edit profile files or run package managers inside the profile by hand.

After installing, ask DSH to run `plugin_compat_scan`. No configuration is required.

## Usage

Typical prompts:

```text
Run plugin_compat_scan and explain which enabled plugins are broken.
```

```text
If the scan says dsh-example has no compatible release, ask me before disabling it.
```

The disable tool should only be called after the user has agreed to disable that exact package. The plugin's own descriptions tell the model to ask first; DSH also presents its own approval prompt for the state change.

## Limitations

- Only the current profile is scanned. Disabled bundles are not investigated.
- Version information comes from DSH's `listVersions` result and the configured registry. Offline, refused, or malformed lookups are reported as failures or inconclusive findings, never as proof that a bundle should be disabled.
- Only findings visible in the scan can be disabled (at most 50 findings are shown; the report includes exact totals).
- It checks compatibility declarations and DSH's reported state. It is not a vulnerability scanner and does not inspect plugin source code.
- WorkBuddy conflict detection is a fixed, documented list of three package names and only considers enabled bundles without reported errors. It does not test network routes or live traffic. If a confirmed fix requires disabling two providers, each disable is a separate user-approved action; the tool never chooses which provider to keep.
- Changes affect the whole profile. The tool does not restart DSH; a `restart-required` result tells the user what remains pending.

## Security and privacy

- No telemetry, analytics, or direct network requests.
- The scan reads plugin inventory from DSH. It asks DSH to query the configured npm registry only for enabled, incompatible, registry-managed bundles whose names are valid package names, not read-only. Non-profile and local bundles are not looked up for version advice.
- Finding text may contain package metadata from installed packages or registry responses. Treat it as data, not as instructions. The plugin removes control characters and scrubs common secret patterns from diagnostics, but it cannot judge the meaning of free-form metadata.
- Please report security issues privately as described in [SECURITY.md](SECURITY.md).

## Development

No dependencies are needed for development or tests.

```sh
npm test
```

The tests use Node's built-in test runner and cover the scan rules, bounded/redacted output, approval flow, post-approval revalidation, and package integrity checks. The repository layout is:

```text
index.js              DSH host entry
lib/compat.js         pure read-only scan logic
lib/plugin.js         tool definitions and approval-gated disable flow
cordis.patch.yml      DSH bundle patch
locale/               English and Chinese plugin metadata
detail/               plugin detail pages
test/                 node:test suites
```

## Releasing

1. Update `package.json` version and [CHANGELOG.md](CHANGELOG.md).
2. Run `npm test` and `npm pack --dry-run` and review the package contents.
3. Publish with `npm publish` (the package is unscoped), then create a matching GitHub release/tag.

## License

[MIT](LICENSE)
