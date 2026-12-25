import test from 'node:test'
import assert from 'node:assert/strict'

import {
  scanProfile,
  pickTarget,
  pickCompatibleTarget,
  normalizeVersionList,
  cleanText,
  scrubSecrets,
  isPackageName,
  findEligibleFindings,
} from '../lib/compat.js'

const RUNTIME = '0.3.0-rc.5'

function version(versionNumber, options = {}) {
  const row = {
    version: versionNumber,
    tags: options.tags ?? [],
    prerelease: options.prerelease ?? false,
    bundle: options.bundle ?? true,
  }
  if (options.incompatible !== undefined) row.incompatible = options.incompatible
  if (options.deprecated !== undefined) row.deprecated = options.deprecated
  return row
}

function bundle(name, overrides = {}) {
  return {
    name,
    version: '1.0.0',
    enabled: true,
    availability: 'profile',
    update: 'registry',
    official: false,
    ...overrides,
  }
}

function incompatibleBundle(name, overrides = {}) {
  return bundle(name, {
    error: {
      code: 'incompatible-version',
      incompatible: [{
        name,
        version: '1.0.0',
        runtimeVersion: RUNTIME,
        requirements: { 'engines.dsh': '>=9.0.0' },
      }],
    },
    ...overrides,
  })
}

function makeManager({ bundles = [], plugins = [], versions = {} } = {}) {
  const calls = []
  return {
    calls,
    async listBundles() {
      calls.push(['listBundles'])
      return bundles
    },
    async listPlugins() {
      calls.push(['listPlugins'])
      return plugins
    },
    async listVersions(name) {
      calls.push(['listVersions', name])
      const entry = versions[name]
      const value = typeof entry === 'function' ? entry(name) : entry
      return value ?? { status: 'listed', versions: [], omitted: 0 }
    },
    async setBundleEnabled() {
      throw new Error('scanProfile must not call setBundleEnabled')
    },
  }
}

test('text helpers flatten spoofing characters and scrub credentials', () => {
  assert.equal(cleanText(' a\n\tb\u202ec\u001b[31m ', 80), 'a b c [31m')
  assert.equal(cleanText('x'.repeat(20), 8), 'xxxxxxx…')
  assert.equal(cleanText(undefined), '')
  assert.equal(cleanText('abcdef', 0), 'abcdef')
  assert.equal(scrubSecrets('https://user:pass@registry.example/a?token=abc&keep=1'), 'https://***@registry.example/a?token=***&keep=1')
  assert.equal(isPackageName('dsh-plugin-compat-doctor'), true)
  assert.equal(isPackageName('@scope/plugin'), true)
  assert.equal(isPackageName('bad\nname'), false)
  assert.equal(isPackageName('../escape'), false)
  assert.equal(isPackageName('a'.repeat(215)), false)
})

test('pickTarget prefers the latest dist-tag, then the newest stable version', () => {
  const tagged = [
    version('3.0.0', { prerelease: true }),
    version('2.5.0'),
    version('2.0.0', { tags: ['latest'] }),
  ]
  assert.deepEqual(
    { version: pickTarget(tagged).target.version, source: pickTarget(tagged).source },
    { version: '2.0.0', source: 'latest' },
  )

  const stableFallback = [
    version('3.0.0', { prerelease: true }),
    version('2.5.0'),
    version('2.4.0'),
  ]
  assert.equal(pickTarget(stableFallback).target.version, '2.5.0')
  assert.equal(pickTarget(stableFallback).source, 'newest-stable')

  const prereleaseOnly = [
    version('3.0.0', { prerelease: true }),
    version('2.9.0', { tags: ['next'], prerelease: true }),
  ]
  assert.equal(pickTarget(prereleaseOnly).target, null)
})

test('pickCompatibleTarget skips incompatible and non-bundle releases when a compatible bundle exists', () => {
  const versions = [
    version('4.0.0', {
      tags: ['latest'],
      incompatible: { requirements: { 'engines.dsh': '>=9.0.0' } },
    }),
    version('3.0.0', { bundle: false }),
    version('2.5.0'),
    version('2.4.0'),
  ]
  const normalized = normalizeVersionList({ status: 'listed', versions, omitted: 0 }).versions
  assert.equal(pickCompatibleTarget(normalized).target.version, '2.5.0')
  assert.equal(pickCompatibleTarget(normalized).source, 'newest-stable')

  const prereleaseOnly = [version('3.0.0-rc.1', { prerelease: true })]
  const normalizedPrerelease = normalizeVersionList({
    status: 'listed',
    versions: prereleaseOnly,
    omitted: 0,
  }).versions
  assert.equal(pickCompatibleTarget(normalizedPrerelease).target.version, '3.0.0-rc.1')
  assert.equal(pickCompatibleTarget(normalizedPrerelease).source, 'newest-prerelease')
  assert.equal(pickCompatibleTarget([]).target, null)
})

test('normalizeVersionList rejects malformed lists and scrubs refusal diagnostics', () => {
  const refused = normalizeVersionList({
    status: 'refused',
    problem: 'network',
    reason: 'failed https://u:p@host/path?token=secret',
    attempts: [{}, {}],
  })
  assert.equal(refused.status, 'refused')
  assert.equal(refused.problem, 'network')
  assert.equal(refused.attempts, 2)
  assert.match(refused.reason, /\*\*\*@host/)
  assert.doesNotMatch(refused.reason, /secret|u:p/)

  const malformed = normalizeVersionList({
    status: 'listed',
    versions: [
      version('2.0.0'),
      version('2.0.0'),
      { nope: true },
    ],
    omitted: 1,
  })
  assert.equal(malformed.status, 'listed')
  assert.equal(malformed.malformed, true)
  assert.equal(malformed.versions.length, 1)
  assert.equal(malformed.omitted, 1)

  const wrongOmitted = normalizeVersionList({ status: 'listed', versions: [], omitted: -1 })
  assert.equal(wrongOmitted.malformed, true)
  assert.equal(normalizeVersionList({ status: 'surprise' }).status, 'invalid')
  assert.equal(normalizeVersionList(null).status, 'invalid')
})

test('enabled incompatible bundle with a compatible update produces advice only', async () => {
  const manager = makeManager({
    bundles: [incompatibleBundle('dsh-example'), bundle('healthy-bundle')],
    plugins: [{ entryId: 'healthy-entry', moduleName: 'healthy', enabled: true, fiberPhase: 'active' }],
    versions: {
      'dsh-example': {
        status: 'listed',
        versions: [version('2.0.0', { tags: ['latest'] })],
        omitted: 0,
      },
    },
  })
  const report = await scanProfile({ pluginManager: manager, runtimeVersion: RUNTIME })

  assert.equal(report.schemaVersion, 1)
  assert.equal(report.tool, 'plugin_compat_scan')
  assert.equal(report.readOnly, true)
  assert.equal(report.runtimeVersion, RUNTIME)
  assert.equal(report.summary.enabledBundles, 2)
  assert.equal(report.summary.incompatibleEnabledBundles, 1)
  assert.equal(report.findings.length, 1)
  const finding = report.findings[0]
  assert.equal(finding.kind, 'update-available')
  assert.equal(finding.eligibleForDisable, false)
  assert.equal(finding.bundle, 'dsh-example')
  assert.equal(finding.version, '1.0.0')
  assert.equal(finding.details.latestVersion, '2.0.0')
  assert.equal(findEligibleFindings(report, 'dsh-example').length, 0)
  assert.deepEqual(manager.calls.filter(call => call[0] === 'listVersions'), [['listVersions', 'dsh-example']])
  assert.equal(manager.calls.some(call => call[0] === 'setBundleEnabled'), false)
})

test('no compatible release is disable-eligible only for a profile-managed registry bundle with evidence', async () => {
  const manager = makeManager({
    bundles: [incompatibleBundle('dsh-stuck')],
    versions: {
      'dsh-stuck': {
        status: 'listed',
        versions: [version('2.0.0', {
          tags: ['latest'],
          incompatible: { requirements: { 'engines.dsh': '>=9.0.0' } },
        })],
        omitted: 0,
      },
    },
  })
  const report = await scanProfile({ pluginManager: manager, runtimeVersion: RUNTIME })
  assert.equal(report.findings.length, 1)
  const finding = report.findings[0]
  assert.equal(finding.kind, 'no-compatible-release')
  assert.equal(finding.severity, 'error')
  assert.equal(finding.eligibleForDisable, true)
  assert.equal(finding.details.latestVersion, '2.0.0')
  assert.equal(report.summary.eligibleForDisable, 1)
  assert.equal(findEligibleFindings(report, 'dsh-stuck').length, 1)
  assert.deepEqual(report.summary.lookupsAttempted, 1)
  assert.equal(report.summary.lookupsFailed, 0)
})

test('an older compatible release beats a newer incompatible latest release', async () => {
  const manager = makeManager({
    bundles: [incompatibleBundle('dsh-mixed')],
    versions: {
      'dsh-mixed': {
        status: 'listed',
        versions: [
          version('3.0.0', {
            tags: ['latest'],
            incompatible: { requirements: { 'engines.dsh': '>=9.0.0' } },
          }),
          version('2.5.0'),
        ],
        omitted: 0,
      },
    },
  })
  const report = await scanProfile({ pluginManager: manager, runtimeVersion: RUNTIME })
  const finding = report.findings[0]
  assert.equal(finding.kind, 'update-available')
  assert.equal(finding.eligibleForDisable, false)
  assert.equal(finding.details.latestVersion, '2.5.0')
  assert.equal(finding.details.targetSource, 'newest-stable')
  assert.equal(finding.details.targetCompatible, true)
  assert.equal(findEligibleFindings(report, 'dsh-mixed').length, 0)
  assert.equal(report.summary.eligibleForDisable, 0)
})

test('a compatible non-bundle release is never used to disable a bundle that still has a compatible bundle', async () => {
  const mixed = await scanProfile({
    pluginManager: makeManager({
      bundles: [incompatibleBundle('dsh-nonbundle-mixed')],
      versions: {
        'dsh-nonbundle-mixed': {
          status: 'listed',
          versions: [
            version('3.0.0', { tags: ['latest'], bundle: false }),
            version('2.5.0'),
          ],
          omitted: 0,
        },
      },
    }),
    runtimeVersion: RUNTIME,
  })
  assert.equal(mixed.findings[0].kind, 'update-available')
  assert.equal(mixed.findings[0].details.latestVersion, '2.5.0')
  assert.equal(mixed.findings[0].eligibleForDisable, false)

  const onlyNonBundle = await scanProfile({
    pluginManager: makeManager({
      bundles: [incompatibleBundle('dsh-nonbundle-only')],
      versions: {
        'dsh-nonbundle-only': {
          status: 'listed',
          versions: [version('3.0.0', { tags: ['latest'], bundle: false })],
          omitted: 0,
        },
      },
    }),
    runtimeVersion: RUNTIME,
  })
  assert.equal(onlyNonBundle.findings[0].kind, 'update-manual')
  assert.equal(onlyNonBundle.findings[0].details.latestVersion, '3.0.0')
  assert.equal(onlyNonBundle.findings[0].details.targetIsBundle, false)
  assert.equal(onlyNonBundle.findings[0].eligibleForDisable, false)
})

test('a compatible prerelease is recommended with a note instead of being called absent', async () => {
  const report = await scanProfile({
    pluginManager: makeManager({
      bundles: [incompatibleBundle('dsh-compatible-rc')],
      versions: {
        'dsh-compatible-rc': {
          status: 'listed',
          versions: [version('2.0.0-rc.1', { prerelease: true })],
          omitted: 0,
        },
      },
    }),
    runtimeVersion: RUNTIME,
  })
  const finding = report.findings[0]
  assert.equal(finding.kind, 'update-available')
  assert.equal(finding.eligibleForDisable, false)
  assert.equal(finding.details.latestVersion, '2.0.0-rc.1')
  assert.equal(finding.details.targetSource, 'newest-prerelease')
  assert.equal(finding.details.targetPrerelease, true)
  assert.match(finding.nextStep, /prerelease/)
  assert.equal(findEligibleFindings(report, 'dsh-compatible-rc').length, 0)
})

test('empty version listing with no omission is sufficient evidence of no compatible release', async () => {
  const manager = makeManager({
    bundles: [incompatibleBundle('dsh-empty')],
    versions: { 'dsh-empty': { status: 'listed', versions: [], omitted: 0 } },
  })
  const report = await scanProfile({ pluginManager: manager, runtimeVersion: RUNTIME })
  assert.equal(report.findings[0].kind, 'no-compatible-release')
  assert.equal(report.findings[0].eligibleForDisable, true)
  assert.equal(report.findings[0].details.latestVersion, null)
})

test('omitted versions prevent inferring that no compatible release exists', async () => {
  const incompatibleOnly = [version('2.0.0-rc.1', {
    prerelease: true,
    incompatible: { requirements: { 'engines.dsh': '>=9.0.0' } },
  })]
  const inconclusive = await scanProfile({
    pluginManager: makeManager({
      bundles: [incompatibleBundle('dsh-prerelease')],
      versions: { 'dsh-prerelease': { status: 'listed', versions: incompatibleOnly, omitted: 2 } },
    }),
    runtimeVersion: RUNTIME,
  })
  assert.equal(inconclusive.findings[0].kind, 'lookup-inconclusive')
  assert.equal(inconclusive.findings[0].eligibleForDisable, false)
  assert.equal(inconclusive.findings[0].details.reasonCode, 'versions-omitted')
  assert.equal(inconclusive.summary.lookupsInconclusive, 1)

  const complete = await scanProfile({
    pluginManager: makeManager({
      bundles: [incompatibleBundle('dsh-prerelease')],
      versions: { 'dsh-prerelease': { status: 'listed', versions: incompatibleOnly, omitted: 0 } },
    }),
    runtimeVersion: RUNTIME,
  })
  assert.equal(complete.findings[0].kind, 'no-compatible-release')
  assert.equal(complete.findings[0].eligibleForDisable, true)
})

test('a visible compatible release is still recommended when the listing is truncated', async () => {
  const report = await scanProfile({
    pluginManager: makeManager({
      bundles: [incompatibleBundle('dsh-compatible-omitted')],
      versions: {
        'dsh-compatible-omitted': {
          status: 'listed',
          versions: [version('2.0.0')],
          omitted: 4,
        },
      },
    }),
    runtimeVersion: RUNTIME,
  })
  assert.equal(report.findings[0].kind, 'update-available')
  assert.equal(report.findings[0].details.latestVersion, '2.0.0')
  assert.equal(report.findings[0].details.versionListingOmitted, 4)
  assert.equal(report.findings[0].eligibleForDisable, false)
})

test('a newer compatible version is recommended even when it is deprecated', async () => {
  const manager = makeManager({
    bundles: [incompatibleBundle('dsh-deprecated')],
    versions: {
      'dsh-deprecated': {
        status: 'listed',
        versions: [version('2.0.0', { tags: ['latest'], deprecated: 'use dsh-new instead' })],
        omitted: 0,
      },
    },
  })
  const report = await scanProfile({ pluginManager: manager, runtimeVersion: RUNTIME })
  const finding = report.findings[0]
  assert.equal(finding.kind, 'update-available')
  assert.equal(finding.details.targetDeprecated, 'use dsh-new instead')
  assert.match(finding.nextStep, /deprecated upstream/)
})

test('non-bundle targets, ambiguous listings, and same-version targets never become disable findings', async () => {
  const notBundle = await scanProfile({
    pluginManager: makeManager({
      bundles: [incompatibleBundle('dsh-not-bundle')],
      versions: {
        'dsh-not-bundle': {
          status: 'listed',
          versions: [version('2.0.0', { tags: ['latest'], bundle: false })],
          omitted: 0,
        },
      },
    }),
    runtimeVersion: RUNTIME,
  })
  assert.equal(notBundle.findings[0].kind, 'update-manual')
  assert.equal(notBundle.findings[0].eligibleForDisable, false)

  const malformed = await scanProfile({
    pluginManager: makeManager({
      bundles: [incompatibleBundle('dsh-malformed')],
      versions: {
        'dsh-malformed': {
          status: 'listed',
          versions: [version('2.0.0'), version('2.0.0')],
          omitted: 0,
        },
      },
    }),
    runtimeVersion: RUNTIME,
  })
  assert.equal(malformed.findings[0].kind, 'lookup-inconclusive')
  assert.equal(malformed.findings[0].details.reasonCode, 'malformed-response')

  const sameVersion = await scanProfile({
    pluginManager: makeManager({
      bundles: [incompatibleBundle('dsh-same')],
      versions: {
        'dsh-same': { status: 'listed', versions: [version('1.0.0')], omitted: 0 },
      },
    }),
    runtimeVersion: RUNTIME,
  })
  assert.equal(sameVersion.findings[0].kind, 'lookup-inconclusive')
  assert.equal(sameVersion.findings[0].details.reasonCode, 'target-matches-installed')
})

test('local, read-only, official, and non-profile bundles are never disable-eligible', async () => {
  const manager = makeManager({
    bundles: [
      incompatibleBundle('dsh-local', { update: undefined }),
      incompatibleBundle('dsh-readonly', { readOnlyReason: 'management-required' }),
      incompatibleBundle('dsh-official', { official: true }),
      incompatibleBundle('dsh-installed', { availability: 'installation' }),
    ],
  })
  const report = await scanProfile({ pluginManager: manager, runtimeVersion: RUNTIME })
  assert.equal(report.findings.length, 4)
  assert.equal(report.findings.every(finding => finding.eligibleForDisable === false), true)
  const byName = Object.fromEntries(report.findings.map(finding => [finding.bundle, finding]))
  assert.equal(byName['dsh-local'].kind, 'incompatible-bundle')
  assert.equal(byName['dsh-local'].details.note, 'not-a-registry-updatable-bundle')
  assert.equal(byName['dsh-readonly'].details.note, 'bundle-is-read-only')
  assert.equal(byName['dsh-official'].kind, 'no-compatible-release')
  assert.equal(byName['dsh-installed'].kind, 'no-compatible-release')
  assert.deepEqual(
    manager.calls.filter(call => call[0] === 'listVersions').map(call => call[1]),
    ['dsh-installed', 'dsh-official'],
  )
  assert.equal(report.summary.eligibleForDisable, 0)
})

test('lookup refusals and exceptions are sanitized, bounded, and not disable-eligible', async () => {
  const manager = makeManager({
    bundles: [incompatibleBundle('dsh-refused'), incompatibleBundle('dsh-throws'), incompatibleBundle('dsh-invalid')],
    versions: {
      'dsh-refused': {
        status: 'refused',
        problem: 'network',
        reason: 'failed https://user:pass@registry.example/x?token=abc&foo=1',
        attempts: [{}, {}],
      },
      'dsh-throws': () => {
        throw new Error('connect failed https://u:p@host/x?password=hunter2&x=1')
      },
      'dsh-invalid': { status: 'unexpected', versions: 'nope' },
    },
  })
  const report = await scanProfile({ pluginManager: manager, runtimeVersion: RUNTIME })
  const byName = Object.fromEntries(report.findings.map(finding => [finding.bundle, finding]))
  assert.equal(byName['dsh-refused'].kind, 'lookup-failed')
  assert.equal(byName['dsh-refused'].eligibleForDisable, false)
  assert.equal(byName['dsh-refused'].details.problem, 'network')
  assert.equal(byName['dsh-refused'].details.attempts, 2)
  assert.match(byName['dsh-refused'].details.diagnostic, /\*\*\*@registry\.example/)
  assert.match(byName['dsh-refused'].details.diagnostic, /token=\*\*\*/)
  assert.doesNotMatch(byName['dsh-refused'].details.diagnostic, /user:pass|abc/)

  assert.equal(byName['dsh-throws'].kind, 'lookup-failed')
  assert.equal(byName['dsh-throws'].details.problem, 'network')
  assert.doesNotMatch(byName['dsh-throws'].details.diagnostic, /u:p|hunter2/)
  assert.match(byName['dsh-throws'].details.diagnostic, /password=\*\*\*/)

  assert.equal(byName['dsh-invalid'].kind, 'lookup-inconclusive')
  assert.equal(byName['dsh-invalid'].details.reasonCode, 'invalid-response')
  assert.equal(report.summary.lookupsFailed, 2)
  assert.equal(report.summary.lookupsInconclusive, 1)
  assert.equal(report.summary.eligibleForDisable, 0)
})

test('two active WorkBuddy providers produce eligible conflict findings without calling the registry', async () => {
  const manager = makeManager({
    bundles: [
      bundle('dsh-workbuddy-bridge', { update: undefined }),
      bundle('dsh-connect-workbuddy', { update: undefined }),
      bundle('dsh-go-workbuddy', { enabled: false, update: undefined }),
    ],
  })
  const report = await scanProfile({ pluginManager: manager, runtimeVersion: RUNTIME })
  assert.equal(report.findings.length, 2)
  assert.equal(report.findings.every(finding => finding.kind === 'workbuddy-conflict'), true)
  assert.equal(report.findings.every(finding => finding.eligibleForDisable === true), true)
  assert.deepEqual(report.findings[0].details.enabledProviders, [
    'dsh-workbuddy-bridge',
    'dsh-connect-workbuddy',
  ])
  assert.deepEqual(manager.calls.filter(call => call[0] === 'listVersions'), [])
  assert.equal(findEligibleFindings(report, 'dsh-go-workbuddy').length, 0)
})

test('a broken WorkBuddy provider does not count as an active route conflict', async () => {
  const manager = makeManager({
    bundles: [
      bundle('dsh-workbuddy-bridge', { update: undefined }),
      incompatibleBundle('dsh-connect-workbuddy'),
    ],
    versions: { 'dsh-connect-workbuddy': { status: 'listed', versions: [], omitted: 0 } },
  })
  const report = await scanProfile({ pluginManager: manager, runtimeVersion: RUNTIME })
  assert.equal(report.findings.length, 1)
  assert.equal(report.findings[0].kind, 'no-compatible-release')
  assert.equal(report.findings[0].bundle, 'dsh-connect-workbuddy')
})

test('one enabled WorkBuddy provider is healthy and produces no conflict finding', async () => {
  const report = await scanProfile({
    pluginManager: makeManager({
      bundles: [bundle('dsh-workbuddy-bridge', { update: undefined })],
    }),
    runtimeVersion: RUNTIME,
  })
  assert.deepEqual(report.findings, [])
  assert.equal(report.summary.eligibleForDisable, 0)
})

test('runtime plugin failures are reported, sanitized, and never disable-eligible', async () => {
  const manager = makeManager({
    plugins: [
      {
        entryId: 'evil\u001b[31m\nentry',
        moduleName: 'bad\u202emodule',
        enabled: true,
        fiberPhase: 'failed',
        diagnostic: 'token=secret https://u:p@host/x\nboom',
      },
      { entryId: 'ok', enabled: true, fiberPhase: 'active' },
      { entryId: 'off', enabled: false, fiberPhase: 'failed' },
    ],
  })
  const report = await scanProfile({ pluginManager: manager, runtimeVersion: RUNTIME })
  assert.equal(report.summary.enabledPlugins, 2)
  assert.equal(report.summary.failedPlugins, 1)
  assert.equal(report.findings.length, 1)
  const finding = report.findings[0]
  assert.equal(finding.kind, 'plugin-runtime-failed')
  assert.equal(finding.eligibleForDisable, false)
  assert.equal(finding.bundle, null)
  assert.doesNotMatch(finding.details.diagnostic, /secret|u:p/)
  assert.match(finding.details.diagnostic, /token=\*\*\*/)
  assert.doesNotMatch(JSON.stringify(report), /\u001b|\u202e/)
  assert.equal(finding.id.includes('\u001b'), false)
})

test('malformed and duplicate inventory entries are ignored with a warning', async () => {
  const manager = makeManager({
    bundles: [
      bundle('dup-bundle'),
      bundle('dup-bundle'),
      { nope: true },
      incompatibleBundle('bad\nname'),
    ],
    plugins: [
      { entryId: 'same', enabled: true, fiberPhase: 'active' },
      { entryId: 'same', enabled: true, fiberPhase: 'failed' },
      { enabled: true },
    ],
  })
  const report = await scanProfile({ pluginManager: manager, runtimeVersion: RUNTIME })
  assert.equal(report.summary.enabledBundles, 2)
  assert.equal(report.summary.enabledPlugins, 1)
  assert.equal(report.summary.failedPlugins, 0)
  assert.match(report.warnings.join(' '), /malformed or duplicate inventory entries/)
  assert.match(report.warnings.join(' '), /not a valid package name/)
  const unsafe = report.findings.find(finding => finding.kind === 'incompatible-bundle')
  assert.ok(unsafe)
  assert.equal(unsafe.eligibleForDisable, false)
  assert.equal(unsafe.details.note, 'unsafe-package-name')
  assert.deepEqual(manager.calls.filter(call => call[0] === 'listVersions'), [])
  assert.doesNotMatch(JSON.stringify(report), /bad\nname/)
})

test('bundle load failures other than incompatibility are reported but not disable-eligible', async () => {
  const manager = makeManager({
    bundles: [
      bundle('dsh-load-failed', {
        error: { code: 'operation-error', diagnostic: 'load exploded at https://u:p@host?token=abc' },
      }),
    ],
  })
  const report = await scanProfile({ pluginManager: manager, runtimeVersion: RUNTIME })
  assert.equal(report.summary.failedBundles, 1)
  assert.equal(report.findings.length, 1)
  const finding = report.findings[0]
  assert.equal(finding.kind, 'bundle-load-failed')
  assert.equal(finding.eligibleForDisable, false)
  assert.equal(finding.details.errorCode, 'operation-error')
  assert.doesNotMatch(finding.details.diagnostic, /u:p|abc/)
  assert.equal(report.findings.some(item => item.kind === 'no-compatible-release'), false)
  assert.deepEqual(manager.calls.filter(call => call[0] === 'listVersions'), [])
})

test('a requirements object cannot pollute prototypes and is rendered as bounded text', async () => {
  const requirements = JSON.parse('{"engines.dsh":">=9.0.0","__proto__":">=9.0.0"}')
  const manager = makeManager({
    bundles: [
      incompatibleBundle('dsh-proto', {
        error: {
          code: 'incompatible-version',
          incompatible: [{ requirements }],
        },
      }),
    ],
  })
  const report = await scanProfile({ pluginManager: manager, runtimeVersion: RUNTIME })
  assert.equal({}.polluted, undefined)
  assert.ok(report.findings[0].details.requirements.some(item => item.startsWith('__proto__:')))
})

test('abort signals stop the scan before any further manager call', async () => {
  const controller = new AbortController()
  const calls = []
  const manager = {
    async listBundles() {
      calls.push('listBundles')
      controller.abort()
      return []
    },
    async listPlugins() {
      calls.push('listPlugins')
      return []
    },
  }
  await assert.rejects(
    scanProfile({ pluginManager: manager, runtimeVersion: RUNTIME }, { signal: controller.signal }),
    error => error && error.name === 'AbortError',
  )
  assert.deepEqual(calls, ['listBundles'])
})

test('findings are bounded and reported as truncated with exact totals', async () => {
  const bundles = Array.from({ length: 54 }, (_, index) =>
    incompatibleBundle(`dsh-bulk-${String(index).padStart(2, '0')}`))
  const manager = makeManager({ bundles })
  const report = await scanProfile({ pluginManager: manager, runtimeVersion: RUNTIME })
  assert.equal(report.findings.length, 50)
  assert.equal(report.summary.findings, 50)
  assert.equal(report.summary.findingsTotal, 54)
  assert.equal(report.summary.findingsTruncated, true)
  assert.equal(report.summary.eligibleForDisable, 50)
  assert.equal(report.summary.eligibleForDisableTotal, 54)
  assert.match(report.warnings.join(' '), /first 50 findings/)
  assert.equal(report.findings.every(finding => finding.eligibleForDisable === true), true)
})

test('scan rejects a missing or malformed manager instead of guessing', async () => {
  await assert.rejects(scanProfile({ pluginManager: null, runtimeVersion: RUNTIME }), /unavailable/)
  await assert.rejects(
    scanProfile({
      pluginManager: { async listBundles() { return {} }, async listPlugins() { return [] } },
      runtimeVersion: RUNTIME,
    }),
    /unexpected inventory/,
  )
})
