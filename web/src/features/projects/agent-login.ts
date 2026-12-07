import type { SecretJson } from '../../data/contract.ts'

export type AgentLogin = 'gateway' | 'account' | 'machine' | 'conflict'

// The claude-code manifest's login secrets (providers/claude-code/provider.ts).
const GATEWAY = ['claude-gateway-url', 'claude-gateway-token']
const ACCOUNT = 'claude-oauth-token'

/**
 * Which login a project's agent runs get, read off the vault list the way resolveRunSecrets resolves it: only secrets
 * of the default environment granted to claude-code count, the project's own login beats the tenant's whole, and at
 * that scope a gateway needs both its secrets and cannot sit beside the account token ('conflict' is a refused run).
 * None is the machine's own login.
 */
export function agentLoginOf(secrets: readonly SecretJson[], project: string): AgentLogin {
  const held = [...GATEWAY, ACCOUNT].flatMap((name) => {
    const named = secrets.filter((s) => s.name === name && s.environment === 'default')
    // As runSecret does: the project's row shadows the tenant's of the same name, granted or not.
    const row = named.find((s) => s.project === project) ?? named.find((s) => s.project === null)
    const usable = row?.grants.some((g) => g.kind === 'provider' && g.subject === 'claude-code')
    return row && usable ? [{ name, own: row.project !== null }] : []
  })
  const own = held.filter((s) => s.own)
  const names = (own.length > 0 ? own : held).map((s) => s.name)
  const gateway = GATEWAY.filter((name) => names.includes(name)).length
  const account = names.includes(ACCOUNT)
  if ((account && gateway > 0) || gateway === 1) return 'conflict'
  if (gateway === 2) return 'gateway'
  return account ? 'account' : 'machine'
}
