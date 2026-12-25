import test from 'node:test'
import assert from 'node:assert/strict'

import { createCompatTools } from '../lib/plugin.js'

const RUNTIME = '0.3.0-rc.5'

class FakeToolArgsError extends Error {
  constructor(violations) {
    super(`invalid arguments: ${violations.join('; ')}`)
    this.name = 'ToolArgsError'
    this.violations = violations
  }
}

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

function setup(initial = {}) {
  const events = []
  const gateCalls = []
  const policyCalls = []
  const state = {
    bundles: initial.bundles ?? [],
    plugins: initial.plugins ?? [],
    versions: initial.versions ?? {},
    mutation: initial.mutation,
    mutationThrows: initial.mutationThrows,
    listBundlesError: initial.listBundlesError,
    onGate: initial.onGate,
    approver: initial.approver ?? { name: 'test-approver' },
    runtimeVersion: initial.runtimeVersion ?? RUNTIME,
  }
  const pluginManager = {
    async listBundles() {
      events.push('listBundles')
      if (state.listBundlesError) throw state.listBundlesError
      return state.bundles
    },
    async listPlugins() {
      events.push('listPlugins')
      return state.plugins
    },
    async listVersions(name) {
      events.push(`listVersions:${name}`)
      const entry = state.versions[name]
      const value = typeof entry === 'function' ? entry(name) : entry
      return value ?? { status: 'listed', versions: [], omitted: 0 }
    },
    async setBundleEnabled(name, enabled) {
      events.push(`setBundleEnabled:${name}:${enabled}`)
      if (state.mutationThrows) throw state.mutationThrows
      if (typeof state.mutation === 'function') return state.mutation(name, enabled)
      return state.mutation ?? { changed: true, application: 'applied', enabled: false }
    },
  }
  const tools = createCompatTools({
    defineTool: definition => definition,
    ToolArgsError: FakeToolArgsError,
    approveEscalation: async (request, context) => {
      events.push('approve')
      gateCalls.push({ request, context })
      if (state.onGate) await state.onGate()
      return 'danger-full-access'
    },
    pluginManager,
    sandboxPolicy: {
      resolve: value => {
        policyCalls.push(value)
        return { mode: initial.mode ?? 'workspace-write' }
      },
    },
    getApproval: () => state.approver,
    runtimeVersion: () => state.runtimeVersion,
  })
  const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]))
  return {
    tools,
    scan: byName.plugin_compat_scan,
    disable: byName.plugin_compat_disable,
    events,
    gateCalls,
    policyCalls,
    state,
  }
}

function makeExec(signal) {
  return {
    agent: { session: { id: 'session-1' } },
    callId: 'call-1',
    signal: signal ?? new AbortController().signal,
  }
}

test('tool metadata matches the documented contract', () => {
  const { tools, scan, disable } = setup()
  assert.deepEqual(tools.map(tool => tool.name), ['plugin_compat_scan', 'plugin_compat_disable'])
  assert.deepEqual(scan.parameters, {})
  assert.equal(disable.parameters.name.type, 'string')
  assert.equal(disable.parameters.name.required, true)
  assert.equal(scan.output.schema.type, 'string')
  assert.deepEqual(scan.output.render({}, 'hello'), [{ type: 'text', text: 'hello' }])
  assert.match(scan.description, /Read-only/)
  assert.match(scan.description, /Never changes/)
  assert.match(disable.description, /approval-gated/)
  assert.match(disable.description, /never installs, removes, updates, or edits files/)
})

test('scan tool returns a read-only JSON report and never asks for approval', async () => {
  const { scan, events, gateCalls } = setup({
    bundles: [incompatibleBundle('dsh-example')],
    versions: {
      'dsh-example': {
        status: 'listed',
        versions: [version('2.0.0', { tags: ['latest'] })],
        omitted: 0,
      },
    },
  })
  const raw = await scan.execute({}, makeExec())
  const report = JSON.parse(raw)
  assert.equal(report.readOnly, true)
  assert.equal(report.runtimeVersion, RUNTIME)
  assert.equal(report.findings[0].kind, 'update-available')
  assert.equal(report.findings[0].eligibleForDisable, false)
  assert.deepEqual(events, ['listBundles', 'listPlugins', 'listVersions:dsh-example'])
  assert.equal(gateCalls.length, 0)
})

test('successful disable re-scans, requests approval, revalidates, and reports the manager result', async () => {
  const { disable, events, gateCalls, policyCalls, state } = setup({
    bundles: [incompatibleBundle('dsh-stuck')],
    versions: { 'dsh-stuck': { status: 'listed', versions: [], omitted: 0 } },
  })
  const exec = makeExec()
  const raw = await disable.execute({ name: '  dsh-stuck  ' }, exec)
  const output = JSON.parse(raw)

  assert.deepEqual(events, [
    'listBundles',
    'listPlugins',
    'listVersions:dsh-stuck',
    'approve',
    'listBundles',
    'listPlugins',
    'listVersions:dsh-stuck',
    'setBundleEnabled:dsh-stuck:false',
  ])
  assert.equal(gateCalls.length, 1)
  const { request, context } = gateCalls[0]
  assert.equal(request.requestedMode, 'danger-full-access')
  assert.equal(request.effectiveMode, 'workspace-write')
  assert.equal(request.subject, 'plugin bundle dsh-stuck')
  assert.match(request.justification, /no newer release compatible with DSH 0\.3\.0-rc\.5/)
  assert.match(request.justification, /only sets the bundle's enabled flag to false/)
  assert.equal(context.approver, state.approver)
  assert.equal(context.agent, exec.agent)
  assert.equal(context.callId, 'call-1')
  assert.equal(context.toolName, 'plugin_compat_disable')
  assert.equal(context.signal, exec.signal)
  assert.deepEqual(policyCalls, [{ session: { id: 'session-1' } }])

  assert.equal(output.schemaVersion, 1)
  assert.equal(output.action, 'disable')
  assert.equal(output.bundle, 'dsh-stuck')
  assert.equal(output.version, '1.0.0')
  assert.equal(output.kind, 'no-compatible-release')
  assert.equal(output.changed, true)
  assert.equal(output.application, 'applied')
  assert.equal(output.enabled, false)
  assert.equal(output.error, null)
  assert.deepEqual(output.warnings, [])
  assert.match(output.nextStep, /now disabled/)
})

test('a missing agent resolves an empty sandbox policy subject', async () => {
  const { disable, policyCalls, gateCalls } = setup({
    bundles: [incompatibleBundle('dsh-stuck')],
  })
  await disable.execute({ name: 'dsh-stuck' }, { callId: 'call-2', signal: new AbortController().signal })
  assert.deepEqual(policyCalls, [{}])
  assert.equal(gateCalls[0].context.agent, undefined)
})

test('disable refuses bundles that are healthy, updateable, or absent before asking for approval', async () => {
  const updateable = setup({
    bundles: [incompatibleBundle('dsh-updateable')],
    versions: {
      'dsh-updateable': {
        status: 'listed',
        versions: [version('2.0.0', { tags: ['latest'] })],
        omitted: 0,
      },
    },
  })
  await assert.rejects(updateable.disable.execute({ name: 'dsh-updateable' }, makeExec()), /not eligible in a fresh scan/)
  assert.equal(updateable.gateCalls.length, 0)
  assert.equal(updateable.events.some(event => event.startsWith('setBundleEnabled:')), false)

  const healthy = setup({ bundles: [bundle('dsh-fine')] })
  await assert.rejects(healthy.disable.execute({ name: 'dsh-fine' }, makeExec()), /not eligible in a fresh scan/)
  assert.equal(healthy.gateCalls.length, 0)
  assert.equal(healthy.events.some(event => event.startsWith('setBundleEnabled:')), false)

  const absent = setup({ bundles: [incompatibleBundle('dsh-stuck')] })
  await assert.rejects(absent.disable.execute({ name: 'dsh-other' }, makeExec()), /not eligible in a fresh scan/)
  assert.equal(absent.gateCalls.length, 0)
  assert.equal(absent.events.some(event => event.startsWith('setBundleEnabled:')), false)
})

test('disable rejects invalid names before touching the plugin manager', async () => {
  const { disable, events } = setup()
  for (const args of [{}, { name: '' }, { name: '   ' }, { name: 5 }, { name: 'bad\nname' }, { name: '../escape' }, { name: 'a'.repeat(215) }]) {
    await assert.rejects(
      disable.execute(args, makeExec()),
      error => error instanceof FakeToolArgsError,
    )
  }
  assert.deepEqual(events, [])
})

test('a denied approval aborts before any mutation', async () => {
  const { disable, events } = setup({
    bundles: [incompatibleBundle('dsh-stuck')],
    onGate: () => {
      throw new Error('approval denied by user')
    },
  })
  await assert.rejects(disable.execute({ name: 'dsh-stuck' }, makeExec()), /approval denied by user/)
  assert.equal(events.includes('approve'), true)
  assert.equal(events.some(event => event.startsWith('setBundleEnabled:')), false)
  assert.equal(events.filter(event => event === 'listBundles').length, 1)
})

test('a bundle that becomes healthy during approval is not disabled', async () => {
  const { disable, events, state } = setup({
    bundles: [incompatibleBundle('dsh-stuck')],
    onGate: () => {
      state.bundles = [bundle('dsh-stuck')]
    },
  })
  await assert.rejects(disable.execute({ name: 'dsh-stuck' }, makeExec()), /plugin state changed after approval/)
  assert.equal(events.some(event => event.startsWith('setBundleEnabled:')), false)
  assert.equal(events.filter(event => event === 'listBundles').length, 2)
})

test('a bundle version that changes during approval invalidates the earlier finding', async () => {
  const { disable, events, state } = setup({
    bundles: [incompatibleBundle('dsh-stuck')],
    onGate: () => {
      state.bundles = [incompatibleBundle('dsh-stuck', { version: '1.0.1' })]
    },
  })
  await assert.rejects(disable.execute({ name: 'dsh-stuck' }, makeExec()), /plugin state changed after approval/)
  assert.equal(events.some(event => event.startsWith('setBundleEnabled:')), false)
})

test('a WorkBuddy conflict uses a conflict-specific justification', async () => {
  const { disable, gateCalls, events } = setup({
    bundles: [
      bundle('dsh-workbuddy-bridge', { update: undefined }),
      bundle('dsh-connect-workbuddy', { update: undefined }),
    ],
  })
  const output = JSON.parse(await disable.execute({ name: 'dsh-workbuddy-bridge' }, makeExec()))
  assert.equal(output.kind, 'workbuddy-conflict')
  assert.equal(output.application, 'applied')
  assert.match(gateCalls[0].request.justification, /multiple WorkBuddy provider bundles are active/)
  assert.match(gateCalls[0].request.justification, /only sets the bundle's enabled flag to false/)
  assert.equal(events.some(event => event.startsWith('listVersions:')), false)
})

test('manager failure results are returned as bounded, sanitized JSON', async () => {
  const { disable } = setup({
    bundles: [incompatibleBundle('dsh-stuck')],
    mutation: {
      changed: false,
      application: 'failed',
      enabled: true,
      error: {
        code: 'operation-error',
        diagnostic: 'pnpm failed at https://user:pass@registry.example/x?token=abc',
      },
      warnings: ['warn\u001b[31m https://u:p@host/x?password=secret'],
    },
  })
  const raw = await disable.execute({ name: 'dsh-stuck' }, makeExec())
  const output = JSON.parse(raw)
  assert.equal(output.application, 'failed')
  assert.equal(output.changed, false)
  assert.equal(output.enabled, true)
  assert.equal(output.error.code, 'operation-error')
  assert.doesNotMatch(output.error.diagnostic, /user:pass|abc/)
  assert.match(output.error.diagnostic, /\*\*\*@registry\.example/)
  assert.match(output.error.diagnostic, /token=\*\*\*/)
  assert.equal(output.warnings.length, 1)
  assert.doesNotMatch(output.warnings[0], /u:p|secret|\u001b/)
  assert.match(output.warnings[0], /password=\*\*\*/)
  assert.match(output.nextStep, /did not complete \(operation-error\)/)
  assert.doesNotMatch(raw, /user:pass|abc|hunter2|u:p|secret/)
})

test('a thrown manager mutation is reported without leaking secrets and without claiming success', async () => {
  const { disable } = setup({
    bundles: [incompatibleBundle('dsh-stuck')],
    mutationThrows: new Error('boom https://u:p@host/x?token=verysecret'),
  })
  const output = JSON.parse(await disable.execute({ name: 'dsh-stuck' }, makeExec()))
  assert.equal(output.application, 'failed')
  assert.equal(output.changed, null)
  assert.equal(output.error.code, 'exception')
  assert.doesNotMatch(JSON.stringify(output), /u:p|verysecret/)
  assert.match(output.error.diagnostic, /token=\*\*\*/)
  assert.match(output.nextStep, /may or may not have been disabled/)
})

test('manager change results are interpreted according to their authoritative application field', async () => {
  const scenarios = [
    {
      mutation: { changed: true, application: 'restart-required', enabled: true, restartReason: 'no-hmr' },
      check: output => {
        assert.equal(output.application, 'restart-required')
        assert.equal(output.restartReason, 'no-hmr')
        assert.match(output.nextStep, /pending and takes effect after a restart/)
      },
    },
    {
      mutation: { changed: true, application: 'applied', enabled: true },
      check: output => {
        assert.equal(output.application, 'applied')
        assert.match(output.nextStep, /still appears enabled/)
        assert.doesNotMatch(output.nextStep, /now disabled/)
      },
    },
    {
      mutation: { changed: true, application: 'applied', enabled: null },
      check: output => {
        assert.match(output.nextStep, /did not report the resulting enabled state/)
      },
    },
    {
      mutation: { changed: false, application: 'applied', enabled: false },
      check: output => {
        assert.match(output.nextStep, /already appears disabled/)
      },
    },
    {
      mutation: { changed: false, application: 'cancelled', enabled: true },
      check: output => {
        assert.match(output.nextStep, /cancelled the change/)
      },
    },
    {
      mutation: { changed: true, application: 'overridden', enabled: true },
      check: output => {
        assert.match(output.nextStep, /not in effect/)
      },
    },
    {
      mutation: { changed: false, application: 'mystery', enabled: true },
      check: output => {
        assert.equal(output.application, 'failed')
        assert.equal(output.error.code, 'invalid-response')
        assert.match(output.nextStep, /did not complete/)
      },
    },
    {
      mutation: () => null,
      check: output => {
        assert.equal(output.application, 'failed')
        assert.equal(output.error.code, 'invalid-response')
        assert.match(output.nextStep, /returned no change result/)
      },
    },
  ]
  for (const scenario of scenarios) {
    const { disable } = setup({
      bundles: [incompatibleBundle('dsh-stuck')],
      mutation: scenario.mutation,
    })
    scenario.check(JSON.parse(await disable.execute({ name: 'dsh-stuck' }, makeExec())))
  }
})

test('scan and disable errors sanitize manager exceptions', async () => {
  const { scan, disable, events } = setup({
    listBundlesError: new Error('inventory broke at https://user:pass@host/x?token=abc'),
  })
  await assert.rejects(scan.execute({}, makeExec()), error => {
    assert.match(error.message, /Could not scan DSH plugin compatibility/)
    assert.doesNotMatch(error.message, /user:pass|abc/)
    assert.match(error.message, /token=\*\*\*/)
    return true
  })
  await assert.rejects(disable.execute({ name: 'dsh-stuck' }, makeExec()), /Could not scan DSH plugin compatibility/)
  assert.deepEqual(events, ['listBundles', 'listBundles'])
})

test('pre-aborted calls stop before any manager call or approval prompt', async () => {
  const { scan, disable, events } = setup({
    bundles: [incompatibleBundle('dsh-stuck')],
  })
  const controller = new AbortController()
  controller.abort()
  const exec = makeExec(controller.signal)
  await assert.rejects(scan.execute({}, exec), error => error && error.name === 'AbortError')
  await assert.rejects(disable.execute({ name: 'dsh-stuck' }, exec), error => error && error.name === 'AbortError')
  assert.deepEqual(events, [])
})
