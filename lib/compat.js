/**
 * Read-only compatibility scan core.
 *
 * This module has no host-service, filesystem, process, or network imports. The
 * caller supplies DSH's plugin manager and runtime version, which keeps every
 * decision testable with a mock manager and makes the trust boundary explicit:
 * manager data is treated as untrusted input and only bounded, sanitized facts
 * are copied into the report returned to the model.
 */

export const REPORT_SCHEMA_VERSION = 1

export const TOOL_NAMES = Object.freeze({
  scan: 'plugin_compat_scan',
  disable: 'plugin_compat_disable',
})

/** Bundles whose host routes overlap when more than one is active. */
export const WORKBUDDY_PROVIDER_NAMES = Object.freeze([
  'dsh-workbuddy-bridge',
  'dsh-connect-workbuddy',
  'dsh-go-workbuddy',
])

const MAX_FINDINGS = 50
const MAX_REQUIREMENTS = 20
const MAX_WARNINGS = 5
const MAX_PACKAGE_NAME = 214
const MAX_VERSION_ROWS = 200

const KIND_ORDER = new Map([
  ['no-compatible-release', 0],
  ['workbuddy-conflict', 1],
  ['incompatible-bundle', 2],
  ['bundle-load-failed', 3],
  ['plugin-runtime-failed', 4],
  ['lookup-failed', 5],
  ['lookup-inconclusive', 6],
  ['update-available', 7],
  ['update-manual', 8],
])

const PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/i
const CONTROL_AND_BIDI_PATTERN = /[\p{Cc}\p{Cf}\u2028\u2029]+/gu

/**
 * Validate the npm package-name shape accepted by the disable tool. Restricting
 * names keeps user-supplied target strings and model-visible output free of
 * whitespace, path separators, and display-spoofing characters.
 */
export function isPackageName(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_PACKAGE_NAME
    && PACKAGE_NAME_PATTERN.test(value)
}

/**
 * Bound and flatten untrusted text for tool output. Control characters,
 * zero-width characters, and bidi overrides are removed to prevent prompt or
 * terminal spoofing; the result is always a single printable line.
 */
export function cleanText(value, max = 200) {
  if (typeof value !== 'string') return ''
  const limit = Number.isInteger(max) && max > 0 ? max : 200
  const source = value.length > limit * 8 ? value.slice(0, limit * 8) : value
  const flattened = source
    .replace(CONTROL_AND_BIDI_PATTERN, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (flattened.length <= limit) return flattened
  return `${flattened.slice(0, Math.max(0, limit - 1))}…`
}

/**
 * Remove URL userinfo and common secret query parameters before an error or
 * diagnostic string can reach the model transcript.
 */
export function scrubSecrets(value) {
  if (typeof value !== 'string') return ''
  return value
    .replace(/(https?:\/\/)[^\s/@]+@/gi, '$1***@')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 ***')
    .replace(
      /((?:access_token|token|auth|authorization|password|passwd|secret|api[-_]?key|key)["']?\s*[=:]\s*["']?)([^\s&,"';]+)/gi,
      '$1***',
    )
}

export function errorText(error, max = 300) {
  try {
    let message = ''
    if (typeof error === 'string') message = error
    else if (error && typeof error === 'object' && typeof error.message === 'string') message = error.message
    return cleanText(scrubSecrets(message), max) || 'unknown error'
  } catch {
    return 'unknown error'
  }
}

export function throwIfAborted(signal) {
  if (!signal) return
  if (typeof signal.throwIfAborted === 'function') signal.throwIfAborted()
  else if (signal.aborted) {
    const error = new Error('Operation aborted')
    error.name = 'AbortError'
    throw error
  }
}

function isAbortError(error, signal) {
  return Boolean(signal && signal.aborted)
    || Boolean(error && typeof error === 'object' && error.name === 'AbortError')
}

function compareText(a, b) {
  const left = String(a)
  const right = String(b)
  return left < right ? -1 : left > right ? 1 : 0
}

function displayPackage(bundle) {
  return bundle.version ? `${bundle.name}@${bundle.version}` : bundle.name
}

function requirementsFromIncompatible(incompatible) {
  try {
    if (!incompatible || typeof incompatible !== 'object' || Array.isArray(incompatible)) return []
    const raw = incompatible.requirements
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return []
    const entries = []
    for (const key of Object.keys(raw).slice(0, MAX_REQUIREMENTS * 2)) {
      const value = raw[key]
      if (typeof value !== 'string') continue
      const cleanKey = cleanText(key, 80)
      const cleanValue = cleanText(value, 80)
      if (!cleanKey || !cleanValue) continue
      const item = `${cleanKey}: ${cleanValue}`
      if (!entries.includes(item)) entries.push(item)
      if (entries.length >= MAX_REQUIREMENTS) break
    }
    return entries
  } catch {
    return []
  }
}

function requirementsFromList(list) {
  const entries = []
  if (!Array.isArray(list)) return entries
  for (const item of list.slice(0, 10)) {
    for (const requirement of requirementsFromIncompatible(item)) {
      if (!entries.includes(requirement)) entries.push(requirement)
      if (entries.length >= MAX_REQUIREMENTS) return entries
    }
  }
  return entries
}

function normalizeBundle(raw) {
  if (!raw || typeof raw !== 'object') return null
  const rawName = typeof raw.name === 'string' ? raw.name : ''
  if (!rawName) return null
  const rawVersion = typeof raw.version === 'string' ? raw.version : ''
  const rawError = raw.error
  const error = rawError && typeof rawError === 'object' ? rawError : null
  const code = error && typeof error.code === 'string' ? cleanText(error.code, 60) : null
  const incompatibleList = error && Array.isArray(error.incompatible) ? error.incompatible.slice(0, 10) : []
  const requirements = requirementsFromList(incompatibleList)
  let diagnostic = ''
  if (error && typeof error.diagnostic === 'string') diagnostic = error.diagnostic
  else if (typeof rawError === 'string') diagnostic = rawError
  return {
    rawName,
    name: cleanText(rawName, MAX_PACKAGE_NAME),
    rawVersion,
    version: cleanText(rawVersion, 64),
    safeName: isPackageName(rawName),
    availability: typeof raw.availability === 'string' ? cleanText(raw.availability, 40) : '',
    official: raw.official === true,
    enabled: raw.enabled === true,
    updateRegistry: raw.update === 'registry',
    readOnly: typeof raw.readOnlyReason === 'string' && raw.readOnlyReason.length > 0,
    hasError: rawError !== null && rawError !== undefined,
    errorCode: code,
    errorDiagnostic: cleanText(scrubSecrets(diagnostic), 300),
    hasIncompat: code === 'incompatible-version' || incompatibleList.length > 0,
    requirements,
  }
}

function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null
  const rawId = typeof raw.entryId === 'string' ? raw.entryId : ''
  if (!rawId) return null
  return {
    rawId,
    id: cleanText(rawId, 100),
    moduleName: typeof raw.moduleName === 'string' ? cleanText(raw.moduleName, 160) : '',
    enabled: raw.enabled === true,
    failed: raw.enabled === true && raw.fiberPhase === 'failed',
    diagnostic: typeof raw.diagnostic === 'string'
      ? cleanText(scrubSecrets(raw.diagnostic), 300)
      : '',
    readOnly: typeof raw.readOnlyReason === 'string' && raw.readOnlyReason.length > 0,
  }
}

function normalizeVersion(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.version !== 'string' || !raw.version.trim()) return null
  const version = cleanText(raw.version, 64)
  if (!version) return null

  let compatible = true
  let incompatible = []
  const rawIncompatible = raw.incompatible
  if (Array.isArray(rawIncompatible)) {
    compatible = rawIncompatible.length === 0
    incompatible = requirementsFromList(rawIncompatible)
  } else if (rawIncompatible !== undefined && rawIncompatible !== null) {
    compatible = false
    incompatible = requirementsFromIncompatible(rawIncompatible)
  }

  const rawTags = Array.isArray(raw.tags) ? raw.tags : []
  const tags = []
  if (rawTags.includes('latest')) tags.push('latest')
  for (const tag of rawTags) {
    if (typeof tag !== 'string' || tag === 'latest') continue
    const cleaned = cleanText(tag, 40)
    if (cleaned && !tags.includes(cleaned) && tags.length < 10) tags.push(cleaned)
  }

  return {
    version,
    tags,
    prerelease: raw.prerelease === true,
    bundle: raw.bundle === true,
    compatible,
    incompatible,
    deprecated: typeof raw.deprecated === 'string' && raw.deprecated.trim()
      ? cleanText(scrubSecrets(raw.deprecated), 160)
      : '',
  }
}

/**
 * Normalize a PluginVersionList from DSH. Any shape anomaly is preserved as a
 * flag so the caller can refuse to infer "no compatible release" from it.
 */
export function normalizeVersionList(result) {
  if (!result || typeof result !== 'object') return { status: 'invalid' }
  if (result.status === 'refused') {
    const allowedProblems = new Set(['not-updatable', 'not-found', 'network', 'unknown'])
    return {
      status: 'refused',
      problem: allowedProblems.has(result.problem) ? result.problem : 'unknown',
      reason: cleanText(scrubSecrets(typeof result.reason === 'string' ? result.reason : ''), 240),
      attempts: Array.isArray(result.attempts) ? Math.min(result.attempts.length, 99) : 0,
    }
  }
  if (result.status !== 'listed' || !Array.isArray(result.versions)) return { status: 'invalid' }

  let malformed = false
  if (result.versions.length > MAX_VERSION_ROWS) {
    return {
      status: 'listed',
      versions: [],
      omitted: Number.isInteger(result.omitted) && result.omitted > 0 ? Math.min(result.omitted, 1_000_000) : 0,
      malformed: true,
    }
  }

  const versions = []
  const seen = new Set()
  for (const raw of result.versions) {
    const version = normalizeVersion(raw)
    if (!version) {
      malformed = true
      continue
    }
    if (seen.has(version.version)) {
      malformed = true
      continue
    }
    seen.add(version.version)
    versions.push(version)
  }

  if (result.omitted !== undefined && (!Number.isInteger(result.omitted) || result.omitted < 0)) {
    malformed = true
  }
  const omitted = Number.isInteger(result.omitted) && result.omitted > 0
    ? Math.min(result.omitted, 1_000_000)
    : 0
  return { status: 'listed', versions, omitted, malformed }
}

/** Prefer the `latest` dist-tag, then the newest stable row, then a prerelease when allowed. */
function choosePreferred(versions, allowPrerelease) {
  const latest = versions.find(version => version.tags.includes('latest'))
  if (latest) return { target: latest, source: 'latest' }
  const stable = versions.find(version => !version.prerelease)
  if (stable) return { target: stable, source: 'newest-stable' }
  if (allowPrerelease && versions.length > 0) return { target: versions[0], source: 'newest-prerelease' }
  return { target: null, source: 'none' }
}

/**
 * Pick the headline release for messages when no compatible release is known.
 * Never selects an arbitrary prerelease.
 */
export function pickTarget(versions) {
  return choosePreferred(versions, false)
}

/**
 * Pick the best compatible release from a newest-first listing. A compatible
 * bundle is preferred over a non-bundle version; only when no compatible bundle
 * exists is a non-bundle target used for a manual-update warning. Prereleases
 * are chosen only when they are the only compatible releases.
 */
export function pickCompatibleTarget(versions) {
  const compatible = versions.filter(version => version.compatible)
  const bundles = compatible.filter(version => version.bundle)
  if (bundles.length > 0) return choosePreferred(bundles, true)
  return choosePreferred(compatible, true)
}

function findingForBundle(bundle, kind, severity, summary, nextStep, eligibleForDisable, details = {}) {
  return {
    id: `bundle:${kind}:${bundle.name || 'unnamed'}`,
    kind,
    severity,
    bundle: bundle.name || null,
    version: bundle.version || null,
    summary,
    nextStep,
    eligibleForDisable: eligibleForDisable === true,
    details,
  }
}

function manualIncompatibleFinding(bundle, runtime, note, extra = {}) {
  return findingForBundle(
    bundle,
    'incompatible-bundle',
    'error',
    `${displayPackage(bundle)} is enabled but incompatible with DSH ${runtime}. The scan cannot safely determine a disable action for it.`,
    'Keep it unchanged. Inspect the bundle in DSH\'s Plugins UI and let the user decide; plugin_compat_disable is not allowed for this bundle.',
    false,
    {
      note,
      requirementsKnown: bundle.requirements.length > 0,
      requirements: bundle.requirements,
      ...extra,
    },
  )
}

function inconclusiveFinding(bundle, runtime, reasonCode, omitted) {
  const explanations = {
    'invalid-response': 'DSH returned an invalid version listing.',
    'malformed-response': 'DSH returned a malformed version listing.',
    'versions-omitted': 'DSH omitted older versions, so the scan cannot prove that no compatible release exists.',
    'target-matches-installed': 'The version listing pointed at the already-installed version.',
  }
  const explanation = explanations[reasonCode] || 'The version listing was inconclusive.'
  return findingForBundle(
    bundle,
    'lookup-inconclusive',
    'warning',
    `${displayPackage(bundle)} is enabled but incompatible with DSH ${runtime}. ${explanation}`,
    'Do not disable automatically from this result. Inspect the bundle in DSH\'s Plugins UI, retry plugin_compat_scan, or update manually. Nothing was changed.',
    false,
    {
      reasonCode,
      versionListingOmitted: omitted,
      requirements: bundle.requirements,
    },
  )
}

function lookupFailedFinding(bundle, runtime, result) {
  return findingForBundle(
    bundle,
    'lookup-failed',
    'warning',
    `${displayPackage(bundle)} is enabled but incompatible with DSH ${runtime}. The registry lookup did not complete (${result.problem}).`,
    'Check DSH\'s plugin registry configuration and network, then rerun plugin_compat_scan, or update manually. The bundle was not changed and is not eligible for disable.',
    false,
    {
      problem: result.problem,
      diagnostic: result.reason,
      attempts: result.attempts,
      requirements: bundle.requirements,
    },
  )
}

function classifyRegistryResult(bundle, runtime, rawResult) {
  const result = normalizeVersionList(rawResult)
  if (result.status === 'refused') return lookupFailedFinding(bundle, runtime, result)
  if (result.status === 'invalid') return inconclusiveFinding(bundle, runtime, 'invalid-response', 0)
  if (result.malformed) return inconclusiveFinding(bundle, runtime, 'malformed-response', result.omitted)

  const compatible = pickCompatibleTarget(result.versions)
  if (compatible.target) {
    const target = compatible.target
    const targetDetails = {
      latestVersion: target.version,
      targetSource: compatible.source,
      targetPrerelease: target.prerelease,
      targetDeprecated: target.deprecated || null,
      targetIsBundle: target.bundle,
      targetCompatible: true,
      versionListingOmitted: result.omitted,
      requirements: bundle.requirements,
    }
    if (target.version === bundle.version) {
      return inconclusiveFinding(bundle, runtime, 'target-matches-installed', result.omitted)
    }
    if (!target.bundle) {
      return findingForBundle(
        bundle,
        'update-manual',
        'warning',
        `${displayPackage(bundle)} is enabled but incompatible with DSH ${runtime}. The recommended newer version (${target.version}) is not declared as a DSH plugin bundle.`,
        'Do not install that version as a plugin update. Review the package release notes manually; this tool did not change anything.',
        false,
        targetDetails,
      )
    }
    const notes = []
    if (target.prerelease) notes.push(' This release is a prerelease; review it before upgrading.')
    if (target.deprecated) notes.push(' The available target is marked deprecated upstream.')
    return findingForBundle(
      bundle,
      'update-available',
      'warning',
      `${displayPackage(bundle)} is enabled but incompatible with DSH ${runtime}. A newer compatible version (${target.version}) is available.${target.prerelease ? ' It is a prerelease.' : ''}`,
      `Update ${bundle.name} to ${target.version} through DSH's plugin management UI, or remove and reinstall that exact version. Then run plugin_compat_scan again.${notes.join('')} Do not override compatibility unless the user explicitly accepts the risk.`,
      false,
      targetDetails,
    )
  }

  // A truncated listing can hide an older compatible release, so it is never
  // sufficient evidence for "no compatible release".
  if (result.omitted > 0) return inconclusiveFinding(bundle, runtime, 'versions-omitted', result.omitted)

  const headline = pickTarget(result.versions)
  if (headline.target && headline.target.version === bundle.version) {
    return inconclusiveFinding(bundle, runtime, 'target-matches-installed', result.omitted)
  }
  const targetDetails = {
    latestVersion: headline.target ? headline.target.version : null,
    targetSource: headline.source,
    targetPrerelease: headline.target ? headline.target.prerelease : false,
    targetDeprecated: headline.target ? headline.target.deprecated || null : null,
    targetIsBundle: headline.target ? headline.target.bundle : null,
    targetCompatible: false,
    versionListingOmitted: 0,
    requirements: bundle.requirements,
  }

  if (bundle.requirements.length === 0) {
    return manualIncompatibleFinding(bundle, runtime, 'no-requirements-reported', targetDetails)
  }

  const eligible = bundle.updateRegistry
    && bundle.safeName
    && !bundle.readOnly
    && !bundle.official
    && bundle.availability === 'profile'
  return findingForBundle(
    bundle,
    'no-compatible-release',
    'error',
    `${displayPackage(bundle)} is enabled but incompatible with DSH ${runtime}. No newer compatible release was found${headline.target ? ` (checked ${headline.target.version})` : ''}.`,
    eligible
      ? `Ask the user whether they still need ${bundle.name}. If the user agrees, call plugin_compat_disable with name "${bundle.name}"; it only disables the bundle and keeps the package installed. If they need it, tell them to wait for a compatible release or use a compatible DSH version. Do not disable without the user's agreement.`
      : 'Do not auto-disable this bundle via plugin_compat_disable. Explain the finding and let the user decide in DSH\'s Plugins UI; nothing was changed.',
    eligible,
    targetDetails,
  )
}

function bundleLoadFailedFinding(bundle) {
  return findingForBundle(
    bundle,
    'bundle-load-failed',
    'error',
    `${displayPackage(bundle)} is enabled but DSH reported a bundle load failure (${bundle.errorCode || 'unknown'}).`,
    'Do not disable automatically. Inspect the diagnostic and the bundle source, and ask the user before changing anything.',
    false,
    {
      errorCode: bundle.errorCode || 'unknown',
      diagnostic: bundle.errorDiagnostic,
      requirements: bundle.requirements,
    },
  )
}

function pluginRuntimeFailedFinding(entry) {
  const label = entry.id || '(unnamed)'
  return {
    id: `plugin:${entry.id || 'unnamed'}`,
    kind: 'plugin-runtime-failed',
    severity: 'error',
    bundle: null,
    version: null,
    summary: `Plugin entry ${label}${entry.moduleName ? ` (${entry.moduleName})` : ''} is enabled but reported fiber phase "failed".`,
    nextStep: 'Do not change plugin state automatically. Tell the user about the failed entry and its diagnostic; inspect it in DSH\'s Plugins UI, and ask the user before any repair.',
    eligibleForDisable: false,
    details: {
      entryId: entry.id,
      moduleName: entry.moduleName,
      diagnostic: entry.diagnostic,
      readOnly: entry.readOnly,
    },
  }
}

function workbuddyConflictFinding(bundle, activeNames) {
  const eligible = bundle.safeName
    && !bundle.readOnly
    && !bundle.official
    && bundle.availability === 'profile'
  return {
    id: `workbuddy-conflict:${bundle.name}`,
    kind: 'workbuddy-conflict',
    severity: 'error',
    bundle: bundle.name,
    version: bundle.version || null,
    summary: `${displayPackage(bundle)} is enabled together with other WorkBuddy providers (${activeNames.join(', ')}). These providers register overlapping routes and should not run together.`,
    nextStep: eligible
      ? 'Ask the user which single WorkBuddy provider they intend to use. Only after the user confirms, call plugin_compat_disable for the extra provider(s), one per call; each call asks for approval and only disables the bundle. Never disable every provider by default.'
      : 'Do not auto-disable this provider. Tell the user about the overlapping providers and let them resolve it in DSH\'s Plugins UI.',
    eligibleForDisable: eligible,
    details: {
      enabledProviders: [...activeNames],
      requirements: bundle.requirements,
    },
  }
}

/**
 * Run the read-only scan. Only `listBundles`, `listPlugins`, and (for eligible
 * incompatible registry bundles) `listVersions` are called. This function never
 * mutates plugin state.
 */
export async function scanProfile({ pluginManager, runtimeVersion }, { signal } = {}) {
  if (!pluginManager || typeof pluginManager.listBundles !== 'function' || typeof pluginManager.listPlugins !== 'function') {
    throw new Error('DSH plugin manager is unavailable')
  }
  const runtime = cleanText(typeof runtimeVersion === 'string' ? runtimeVersion : '', 64) || 'unknown'
  const warnings = []
  const warn = message => {
    if (warnings.length < MAX_WARNINGS && !warnings.includes(message)) warnings.push(message)
  }

  throwIfAborted(signal)
  const rawBundles = await pluginManager.listBundles()
  throwIfAborted(signal)
  const rawPlugins = await pluginManager.listPlugins()
  if (!Array.isArray(rawBundles) || !Array.isArray(rawPlugins)) {
    throw new Error('DSH plugin manager returned an unexpected inventory')
  }

  const bundles = []
  const plugins = []
  const seenBundleNames = new Set()
  const seenEntryIds = new Set()
  let inventoryMalformed = false

  for (const raw of rawBundles) {
    let bundle = null
    try {
      bundle = normalizeBundle(raw)
    } catch {
      bundle = null
    }
    if (!bundle) {
      inventoryMalformed = true
      continue
    }
    if (seenBundleNames.has(bundle.rawName)) {
      inventoryMalformed = true
      continue
    }
    seenBundleNames.add(bundle.rawName)
    bundles.push(bundle)
  }

  for (const raw of rawPlugins) {
    let entry = null
    try {
      entry = normalizeEntry(raw)
    } catch {
      entry = null
    }
    if (!entry) {
      inventoryMalformed = true
      continue
    }
    if (seenEntryIds.has(entry.rawId)) {
      inventoryMalformed = true
      continue
    }
    seenEntryIds.add(entry.rawId)
    plugins.push(entry)
  }
  if (inventoryMalformed) {
    warn('DSH returned malformed or duplicate inventory entries; they were ignored.')
  }

  const findings = []
  let lookupsAttempted = 0
  let lookupsFailed = 0
  let lookupsInconclusive = 0

  const sortedBundles = [...bundles].sort((a, b) => compareText(a.rawName, b.rawName))
  for (const bundle of sortedBundles) {
    if (!bundle.enabled) continue
    if (!bundle.safeName) {
      warn('A bundle name returned by DSH was not a valid package name and was not queried.')
    }

    if (bundle.hasError && bundle.hasIncompat) {
      const lookupAllowed = bundle.safeName && !bundle.readOnly && bundle.updateRegistry
      if (!lookupAllowed) {
        let note = 'not-a-registry-updatable-bundle'
        if (!bundle.safeName) note = 'unsafe-package-name'
        else if (bundle.readOnly) note = 'bundle-is-read-only'
        findings.push(manualIncompatibleFinding(bundle, runtime, note))
        continue
      }

      lookupsAttempted += 1
      let rawResult
      try {
        throwIfAborted(signal)
        rawResult = await pluginManager.listVersions(bundle.rawName, undefined, signal)
        throwIfAborted(signal)
      } catch (error) {
        if (isAbortError(error, signal)) throw error
        rawResult = {
          status: 'refused',
          problem: 'network',
          reason: errorText(error, 240),
          attempts: [],
        }
      }
      if (rawResult && rawResult.status === 'refused') lookupsFailed += 1
      const finding = classifyRegistryResult(bundle, runtime, rawResult)
      if (finding.kind === 'lookup-inconclusive') lookupsInconclusive += 1
      findings.push(finding)
      continue
    }

    if (bundle.hasError) {
      findings.push(bundleLoadFailedFinding(bundle))
    }
  }

  const activeWorkbuddy = WORKBUDDY_PROVIDER_NAMES
    .map(name => bundles.find(bundle => bundle.rawName === name))
    .filter(bundle => bundle && bundle.enabled && !bundle.hasError)
  if (activeWorkbuddy.length >= 2) {
    const activeNames = activeWorkbuddy.map(bundle => bundle.rawName)
    for (const bundle of activeWorkbuddy) {
      findings.push(workbuddyConflictFinding(bundle, activeNames))
    }
  }

  for (const entry of plugins) {
    if (entry.failed) findings.push(pluginRuntimeFailedFinding(entry))
  }

  const totalEligible = findings.filter(finding => finding.eligibleForDisable).length
  findings.sort((a, b) => {
    const kindDiff = (KIND_ORDER.get(a.kind) ?? 99) - (KIND_ORDER.get(b.kind) ?? 99)
    return kindDiff !== 0 ? kindDiff : compareText(a.id, b.id)
  })
  const totalFindings = findings.length
  const visibleFindings = findings.slice(0, MAX_FINDINGS)
  if (totalFindings > MAX_FINDINGS) {
    warn(`Only the first ${MAX_FINDINGS} findings are shown; address them and run the scan again.`)
  }

  const enabledBundles = bundles.filter(bundle => bundle.enabled)
  const failedEntries = plugins.filter(entry => entry.enabled && entry.failed)
  throwIfAborted(signal)
  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    tool: TOOL_NAMES.scan,
    readOnly: true,
    runtimeVersion: runtime,
    summary: {
      enabledBundles: enabledBundles.length,
      enabledPlugins: plugins.filter(entry => entry.enabled).length,
      enabledBundlesWithoutError: enabledBundles.filter(bundle => !bundle.hasError).length,
      failedBundles: enabledBundles.filter(bundle => bundle.hasError).length,
      incompatibleEnabledBundles: enabledBundles.filter(bundle => bundle.hasIncompat).length,
      failedPlugins: failedEntries.length,
      lookupsAttempted,
      lookupsFailed,
      lookupsInconclusive,
      findings: visibleFindings.length,
      findingsTotal: totalFindings,
      findingsTruncated: totalFindings > MAX_FINDINGS,
      eligibleForDisable: visibleFindings.filter(finding => finding.eligibleForDisable).length,
      eligibleForDisableTotal: totalEligible,
    },
    findings: visibleFindings,
    warnings,
  }
}

/**
 * Return only disable-eligible findings for an exact bundle name. The caller
 * treats zero or multiple matches as a refusal.
 */
export function findEligibleFindings(report, name) {
  if (!report || !Array.isArray(report.findings)) return []
  return report.findings.filter(finding =>
    finding
    && finding.eligibleForDisable === true
    && finding.bundle === name)
}
