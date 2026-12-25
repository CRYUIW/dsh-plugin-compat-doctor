/**
 * DSH host entry for Plugin Compat Doctor.
 *
 * The plugin registers two tools and no Config schema, client module, hooks, or
 * watchers. All state comes from DSH's official services at call time.
 */

import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import { approveEscalation } from '@deepseek-ai/dsh-sandbox'
import { getDshRuntimeVersion } from '@deepseek-ai/dsh-app-boot'
import { createCompatTools } from './lib/plugin.js'

export const name = 'plugin-compat-doctor'
export const inject = ['tools', 'pluginManager', 'sandboxPolicy']

export function apply(ctx) {
  const tools = createCompatTools({
    defineTool,
    ToolArgsError,
    approveEscalation,
    pluginManager: ctx.pluginManager,
    sandboxPolicy: ctx.sandboxPolicy,
    getApproval: () => ctx.get('approval'),
    runtimeVersion: () => getDshRuntimeVersion(),
  })
  for (const tool of tools) ctx.tools.register(tool)
}
