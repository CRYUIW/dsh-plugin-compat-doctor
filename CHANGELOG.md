# Changelog

All notable changes to this project are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-26

### Added

- Read-only `plugin_compat_scan` tool for enabled incompatible bundles, bundle load failures, failed plugin runtime entries, registry compatibility advice, and WorkBuddy provider conflicts.
- Approval-gated `plugin_compat_disable` tool that re-scans before and after approval and only disables one eligible bundle without removing or updating it.
- Compatibility-aware release selection: prefers a compatible plugin bundle, then a compatible prerelease with a warning, and never treats a newer incompatible release as hiding an older compatible one.
- Conservative refusal to infer "no compatible release" from malformed, incomplete, truncated, or failed version listings.
- English and Chinese plugin metadata, plugin detail pages, documentation, tests, and publishing configuration.
- Bounded output handling and credential scrubbing for manager diagnostics.
