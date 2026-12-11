import type { EsteiraFlowJson } from '../../../data/contract.ts'

// The Esteira canvas's model on the web side: the graph comes built from the server (control-plane
// src/flows/esteira.ts `flowToGraph`, a port of cx-env src/ui/esteira-graph.ts), so only its types, the synthetic ids
// and the Portuguese names of the node types live here.

export type EsteiraView = EsteiraFlowJson
export type FlowGraph = EsteiraView['graph']
export type GraphNode = FlowGraph['nodes'][number]
export type GraphEdge = FlowGraph['edges'][number]
export type EsteiraRun = NonNullable<EsteiraView['run']>
export type RunOverlay = EsteiraRun['overlay']
export type NodeOverlay = RunOverlay['nodes'][string]
export type RunSummary = EsteiraView['runs'][number]
export type AuditEntry = EsteiraView['history']['audit'][number]
export type XY = { x: number; y: number }

export const PARKED_ID = '__parked'
export const TRIGGER_PREFIX = 'trigger:'

/**
 * Names of the node types as the canvas prints them: cx-env's for the types both have, and one in the same voice for
 * the DevRounds kinds cx-env has no node for (finish, join, race, pull_request, cleanup, measure, revert, patrol).
 * `job` is the Tipo select's name for a job node, drawn as an agent or a command by its job type.
 */
export const TYPE_LABEL: Readonly<Record<string, string>> = {
  agent: 'Agente',
  shell: 'Comando',
  branch: 'Condição',
  approval: 'Aprovação',
  wait: 'Aguardar',
  map: 'Subfluxo em lote',
  action: 'Ação',
  enqueue: 'Enfileirar',
  park: 'Parar',
  job: 'Agente / Comando',
  trigger: 'Gatilho',
  end: 'Fim',
  parked: 'Parada',
  finish: 'Fim',
  join: 'Juntar',
  race: 'Corrida',
  pull_request: 'Pull request',
  cleanup: 'Limpeza',
  measure: 'Medir',
  revert: 'Reverter',
  patrol: 'Patrulha',
  code: 'Código',
}

export function isSynthetic(id: string): boolean {
  return id === PARKED_ID || id.startsWith(TRIGGER_PREFIX)
}
