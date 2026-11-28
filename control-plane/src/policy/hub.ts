import type { MaxRisk, ToolRisk } from '../db/schema.ts'
import { familyOf, riskWithin } from '../engines/hub/contract.ts'

// The one place that decides whether a run may call a hub tool (P4 design §2.B 12), next to the secret grants
// (grants.ts). Default deny: a family the job type does not list, a risk above its max, and a publish-external tool a
// human did not name in allow_publish are all refused, before any secret is read or any request leaves.

/** What a run's hub token allows: its job type's `hub` block when the run was offered (hub_tokens). */
export type HubScope = { families: readonly string[]; maxRisk: MaxRisk; allowPublish: readonly string[] }

/** Why `tool` is refused to a run holding `scope`, or null when it may call it. */
export function toolRefusal(scope: HubScope, tool: { name: string; risk: ToolRisk }): string | null {
  const family = familyOf(tool.name)
  if (!scope.families.includes(family)) return `family ${family} is not in the job type's hub.families`
  if (tool.risk === 'publish-external') {
    return scope.allowPublish.includes(tool.name)
      ? null
      : 'it publishes externally and is not in the job type hub.allow_publish (a human sets it)'
  }
  return riskWithin(tool.risk, scope.maxRisk) ? null : `its risk ${tool.risk} is above the job type hub.max_risk`
}
