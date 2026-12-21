// PreToolUse(Agent|Task|Workflow): delegated agent work routes through farm-out's farm.sh, not the
// built-in tools. The plugin ships the rule as its own guard because personal settings and hooks
// never load in a plugin eval or on another machine, and there the fallback to Agent went unrefused.
//
// Denied: every Workflow call, and an Agent/Task call whose subagent_type is not a named agent.
// Named agents are deliberate choices, not loose delegation; web-fetch is the harness's WebFetch
// stand-in for sessions without that tool. Never rewritten, never approved.
import type { Guard } from './core.ts'

const ROUTED = new Set(['Agent', 'Task', 'Workflow'])

const NAMED_AGENT = /^(?:Explore|Plan|librarian|web-fetch|codex:rescue|statusline-setup|workflows:.*|plugin-dev:.*)$/

export const farmRoutingGuard: Guard = async (payload, io) => {
  const tool = String(payload?.tool_name ?? '')
  if (!ROUTED.has(tool)) return {}

  // A farm child IS the farm, and its runners delegate further; an install with no CLIProxyAPI
  // wrappers cannot run farm.sh at all and opts out by name.
  if (io.env('FARM_OUT_CHILD') === '1' || io.env('WORKFLOWS_AGENT_TOOL') === 'allow') return {}

  if (tool !== 'Workflow') {
    const type = ((payload.tool_input ?? {}) as Record<string, unknown>).subagent_type
    if (typeof type === 'string' && NAMED_AGENT.test(type)) return {}
  }

  const scripts = `${io.pluginRoot}/skills/farm-out/scripts`
  return {
    deny:
      'Delegated agent work routes through the farm-out skill, not the built-in tools. Use ' +
      `${scripts}/farm.sh (--tasks for one row or a fan-out, or --workflow), or ${scripts}/farm-team.sh ` +
      'for a team. Give the task a checkable artifact and pass --expect.',
  }
}
