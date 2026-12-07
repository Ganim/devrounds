import type { SecretJson } from '../../data/contract.ts'

export type AgentLogin = 'api-key' | 'account' | 'machine' | 'conflict'

// The claude-code manifest's login secrets (providers/claude-code/provider.ts) and the label each shows as.
const LOGINS = [
  { name: 'anthropic-api-key', kind: 'api-key' },
  { name: 'claude-oauth-token', kind: 'account' },
] as const

/**
 * Which login a project's agent runs get, read off the vault list the way resolveRunSecrets resolves it: only secrets
 * of the default environment granted to claude-code count, the project's own beat the tenant's, and two at the same
 * scope are a refused run ('conflict'). None is the machine's own login.
 */
export function agentLoginOf(secrets: readonly SecretJson[], project: string): AgentLogin {
  const granted = LOGINS.flatMap(({ name, kind }) => {
    const named = secrets.filter((s) => s.name === name && s.environment === 'default')
    // As runSecret does: the project's row shadows the tenant's of the same name, granted or not.
    const row = named.find((s) => s.project === project) ?? named.find((s) => s.project === null)
    const usable = row?.grants.some((g) => g.kind === 'provider' && g.subject === 'claude-code')
    return row && usable ? [{ kind, own: row.project !== null }] : []
  })
  const own = granted.filter((g) => g.own)
  const kept = own.length > 0 ? own : granted
  if (kept.length > 1) return 'conflict'
  return kept[0]?.kind ?? 'machine'
}
