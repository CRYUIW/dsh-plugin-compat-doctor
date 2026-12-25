/**
 * Tool layer for Plugin Compat Doctor.
 *
 * Host imports are injected by index.js, so this module depends only on the
 * pure scan core and can be tested without loading DSH.
 */

import {
  TOOL_NAMES,
  REPORT_SCHEMA_VERSION,
  cleanText,
  scrubSecrets,
  errorText,
  isPackageName,
  throwIfAborted,
  findEligibleFindings,
  scanProfile,
} from './compat.js'

const KNOWN_APPLICATIONS = new Set([
  'applied',
  'restart-required',
  'overridden',
  'failed',
  'cancelled',
])

const DISABLE_ELIGIBLE_KINDS = new Set(['no-compatible-release', 'workbuddy-conflict'])

const SCAN_DESCRIPTION = [
  'Read-only compatibility doctor for this DSH profile.',
  'Uses DSH\'s plugin manager to inspect enabled bundles and plugin entries, then reports incompatible bundles, failed plugin entries, and conflicting WorkBuddy provider bundles.',
  'Only for enabled, incompatible registry bundles does it ask DSH\'s configured registry for newer versions and mark whether no compatible release exists.',
  'Returns JSON with findings and eligibleForDisable flags. Never changes files, plugins, or settings.',
  'Start here when a plugin is broken, after a DSH upgrade, or when several WorkBuddy provider bundles may be enabled.',
].join(' ')

const DISABLE_DESCRIPTION = [
  'Disable exactly one plugin bundle that a fresh plugin_compat_scan marks eligibleForDisable.',
  'This is a separate, approval-gated action: it reruns the scan, asks for the user\'s sandbox escalation approval through DSH, verifies the finding is still valid, then calls the official plugin manager to set the bundle\'s enabled flag to false.',
  'It never installs, removes, updates, or edits files, and never disables compatible, updateable, runtime-failed, or unverified bundles.',
  'If the user has not agreed to disable this specific package, do not call this tool; explain the scan first.',
  'Returns JSON with the manager\'s change result and a nextStep.',
].join(' ')

function readTargetName(args, ToolArgsError) {
  const raw = args && typeof args === 'object' ? args.name : undefined
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new ToolArgsError(['name must be a non-empty npm package name'])
  }
  const name = raw.trim()
  if (!isPackageName(name)) {
    throw new ToolArgsError(['name must be a valid npm package name (214 characters or fewer)'])
  }
  return name
}

function summarizeManagerError(error) {
  if (!error || typeof error !== 'object') return null
  const code = typeof error.code === 'string' && error.code.trim()
    ? cleanText(error.code, 60)
    : 'unknown'
  const diagnostic = typeof error.diagnostic === 'string'
    ? cleanText(scrubSecrets(error.diagnostic), 300)
    : ''
  return { code: code || 'unknown', diagnostic }
}

function summarizeWarnings(warnings) {
  if (!Array.isArray(warnings)) return []
  const output = []
  for (const warning of warnings.slice(0, 5)) {
    if (typeof warning !== 'string') continue
    const cleaned = cleanText(scrubSecrets(warning), 200)
    if (cleaned && !output.includes(cleaned)) output.push(cleaned)
  }
  return output
}

function justificationFor(finding, runtimeVersion) {
  const label = finding.version ? `${finding.bundle}@${finding.version}` : finding.bundle
  if (finding.kind === 'workbuddy-conflict') {
    return `Disable plugin bundle ${label}: multiple WorkBuddy provider bundles are active and register overlapping routes. This only sets the bundle's enabled flag to false; the package stays installed.`
  }
  return `Disable plugin bundle ${label}: plugin_compat_scan found no newer release compatible with DSH ${runtimeVersion}. This only sets the bundle's enabled flag to false; the package stays installed.`
}

function disableNextStep(result, error, name) {
  if (!result) {
    return 'DSH returned no change result. The bundle may or may not have been disabled. Tell the user and run plugin_compat_scan to check the current state before doing anything else.'
  }
  if (result.application === 'failed') {
    const code = error && error.code ? ` (${error.code})` : ''
    return `Disabling did not complete${code}. Tell the user the error and diagnostic; do not retry until the cause is fixed. Run plugin_compat_scan to confirm the bundle's current state.`
  }
  if (result.application === 'cancelled') {
    return 'DSH cancelled the change; nothing was changed. Ask the user before trying again.'
  }
  if (result.application === 'overridden') {
    return 'The disabled state was saved but is overridden by a higher-priority layer, so it is not in effect. Tell the user; do not retry.'
  }
  if (result.application === 'restart-required') {
    return 'The change is pending and takes effect after a restart. Ask the user to restart DSH, then run plugin_compat_scan again; do not assume the bundle is already inactive.'
  }

  // application === 'applied'
  if (result.enabled === true) {
    return `DSH reported the change applied, but ${name} still appears enabled. Tell the user and run plugin_compat_scan before doing anything else; do not claim it was disabled.`
  }
  if (result.enabled === false && result.changed === true) {
    return `The bundle is now disabled. The package remains installed; run plugin_compat_scan again to confirm. Re-enable it only if the user asks.`
  }
  if (result.enabled === false && result.changed === false) {
    return 'DSH applied the request without changing anything; the bundle already appears disabled. Run plugin_compat_scan again to confirm.'
  }
  if (result.enabled === null && result.changed === true) {
    return 'DSH applied the change but did not report the resulting enabled state. Run plugin_compat_scan again to confirm the bundle is disabled.'
  }
  return 'DSH reported the request applied but the result is incomplete. Run plugin_compat_scan again to confirm the bundle\'s state before telling the user it is disabled.'
}

/**
 * Build the two DSH tool definitions. `defineTool`, `ToolArgsError`, and
 * `approveEscalation` are passed in by index.js.
 */
export function createCompatTools({
  defineTool,
  ToolArgsError,
  approveEscalation,
  pluginManager,
  sandboxPolicy,
  getApproval,
  runtimeVersion,
}) {
  if (typeof defineTool !== 'function') throw new Error('defineTool is required')
  if (typeof ToolArgsError !== 'function') throw new Error('ToolArgsError is required')
  if (typeof approveEscalation !== 'function') throw new Error('approveEscalation is required')
  if (!pluginManager) throw new Error('pluginManager is required')
  if (!sandboxPolicy || typeof sandboxPolicy.resolve !== 'function') {
    throw new Error('sandboxPolicy is required')
  }

  const readRuntimeVersion = typeof runtimeVersion === 'function'
    ? runtimeVersion
    : () => runtimeVersion

  async function runScan(signal) {
    let runtime
    try {
      runtime = readRuntimeVersion()
    } catch (error) {
      throw new Error(`Could not determine the DSH runtime version: ${errorText(error, 200)}`)
    }
    try {
      return await scanProfile({ pluginManager, runtimeVersion: runtime }, { signal })
    } catch (error) {
      if ((signal && signal.aborted) || (error && typeof error === 'object' && error.name === 'AbortError')) {
        throw error
      }
      throw new Error(`Could not scan DSH plugin compatibility: ${errorText(error, 300)}`)
    }
  }

  const scanTool = defineTool({
    name: TOOL_NAMES.scan,
    description: SCAN_DESCRIPTION,
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(_args, exec) {
      throwIfAborted(exec && exec.signal)
      const report = await runScan(exec && exec.signal)
      return JSON.stringify(report, null, 2)
    },
  })

  const disableTool = defineTool({
    name: TOOL_NAMES.disable,
    description: DISABLE_DESCRIPTION,
    parameters: {
      name: {
        type: 'string',
        required: true,
        description: 'Exact bundle package name from a finding whose eligibleForDisable field is true in a fresh plugin_compat_scan.',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      const name = readTargetName(args, ToolArgsError)
      const signal = exec && exec.signal
      throwIfAborted(signal)

      const report = await runScan(signal)
      const eligibleBefore = findEligibleFindings(report, name)
      if (eligibleBefore.length === 0) {
        throw new Error(
          `Refusing to disable ${name}: it is not eligible in a fresh scan. Run plugin_compat_scan first and choose only a bundle whose finding has eligibleForDisable true. Nothing was changed.`,
        )
      }
      if (eligibleBefore.length > 1) {
        throw new Error(
          `Refusing to disable ${name}: the fresh scan returned multiple disable-eligible findings for this bundle, so the action is ambiguous. Nothing was changed.`,
        )
      }
      const finding = eligibleBefore[0]
      if (!DISABLE_ELIGIBLE_KINDS.has(finding.kind)) {
        throw new Error(
          `Refusing to disable ${name}: the finding kind is not allowed for automatic disabling. Nothing was changed.`,
        )
      }

      const agent = exec ? exec.agent : undefined
      const policy = sandboxPolicy.resolve(agent === undefined ? {} : { session: agent.session })
      if (!policy || typeof policy.mode !== 'string') {
        throw new Error('Could not resolve the current DSH sandbox policy; nothing was changed.')
      }

      throwIfAborted(signal)
      await approveEscalation(
        {
          requestedMode: 'danger-full-access',
          effectiveMode: policy.mode,
          subject: `plugin bundle ${name}`,
          justification: justificationFor(finding, report.runtimeVersion),
        },
        {
          approver: typeof getApproval === 'function' ? getApproval() : undefined,
          agent,
          callId: exec && exec.callId,
          toolName: TOOL_NAMES.disable,
          signal,
        },
      )
      throwIfAborted(signal)

      // The profile can change while the approval prompt is open. Re-scan and
      // require the exact finding (kind, name, version) to still be eligible.
      const fresh = await runScan(signal)
      throwIfAborted(signal)
      const eligibleAfter = findEligibleFindings(fresh, name)
      const stillValid = eligibleAfter.length === 1
        && eligibleAfter[0].id === finding.id
        && eligibleAfter[0].kind === finding.kind
        && eligibleAfter[0].version === finding.version
      if (!stillValid) {
        throw new Error(
          `Refusing to disable ${name}: the plugin state changed after approval and the earlier finding no longer matches. Nothing was changed. Run plugin_compat_scan again.`,
        )
      }
      throwIfAborted(signal)

      let result
      try {
        result = await pluginManager.setBundleEnabled(name, false)
      } catch (error) {
        return JSON.stringify({
          schemaVersion: REPORT_SCHEMA_VERSION,
          action: 'disable',
          bundle: name,
          version: finding.version || null,
          kind: finding.kind,
          changed: null,
          application: 'failed',
          enabled: null,
          restartReason: null,
          error: { code: 'exception', diagnostic: errorText(error, 300) },
          warnings: [],
          nextStep: 'DSH did not return a change result, so the bundle may or may not have been disabled. Tell the user and run plugin_compat_scan to check the current state before doing anything else.',
        }, null, 2)
      }

      const safeResult = result && typeof result === 'object' ? result : null
      let application = safeResult
        && typeof safeResult.application === 'string'
        && KNOWN_APPLICATIONS.has(safeResult.application)
        ? safeResult.application
        : 'failed'
      let managerError = summarizeManagerError(safeResult && safeResult.error)
      if (!safeResult) {
        managerError = {
          code: 'invalid-response',
          diagnostic: 'plugin manager returned no change result',
        }
      } else if (application === 'failed' && safeResult.application !== 'failed') {
        managerError = {
          code: 'invalid-response',
          diagnostic: 'plugin manager returned an unrecognized application value',
        }
      }

      const enabled = safeResult && typeof safeResult.enabled === 'boolean' ? safeResult.enabled : null
      const changed = safeResult && typeof safeResult.changed === 'boolean' ? safeResult.changed : null
      const normalizedResult = {
        application,
        enabled,
        changed,
      }
      const payload = {
        schemaVersion: REPORT_SCHEMA_VERSION,
        action: 'disable',
        bundle: name,
        version: finding.version || null,
        kind: finding.kind,
        changed,
        application,
        enabled,
        restartReason: safeResult && typeof safeResult.restartReason === 'string'
          ? cleanText(safeResult.restartReason, 60)
          : null,
        error: managerError,
        warnings: safeResult ? summarizeWarnings(safeResult.warnings) : [],
        nextStep: disableNextStep(safeResult ? normalizedResult : null, managerError, name),
      }
      return JSON.stringify(payload, null, 2)
    },
  })

  return [scanTool, disableTool]
}
