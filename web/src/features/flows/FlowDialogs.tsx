import { type FormEvent, useState } from 'react'
import type { FlowCatalogJson, FlowChangeJson, FlowJson, FlowPlanJson } from '../../data/contract.ts'
import { useFlowPlan, useFlowWrites } from '../../data/flows.ts'
import { useFlow, useFlowVersions } from '../../data/resources.ts'
import {
  Badge,
  Banner,
  Button,
  Dialog,
  ErrorBox,
  Field,
  Input,
  Loading,
  Mono,
  Segmented,
  Stack,
  Text,
  Time,
  useToast,
} from '../../ui/index.ts'
import { type Doc, type EdgeKind, labelsOf } from './flows.ts'

const LABEL = /^[a-z][a-z0-9_-]{0,63}$/

/** Drawn edge from `from` to `to`: which outcome it follows (or, out of a join or race, which branch it opens). */
export function ConnectDialog({
  doc,
  catalog,
  from,
  to,
  onClose,
  onConnect,
}: {
  doc: Doc
  catalog: FlowCatalogJson
  from: string
  to: string
  onClose: () => void
  onConnect: (kind: EdgeKind, label: string) => void
}) {
  const node = doc.nodes[from]
  const opens = node?.kind === 'join' || node?.kind === 'race'
  const [kind, setKind] = useState<EdgeKind>(opens ? 'branch' : 'next')
  const field = kind === 'branch' ? 'branches' : 'next'
  const taken = Object.keys(node?.[field] ?? {})
  const offered = kind === 'branch' ? [] : labelsOf(node, catalog).filter((l) => !taken.includes(l))
  const [label, setLabel] = useState(offered[0] ?? '')
  const error =
    label === ''
      ? null
      : !LABEL.test(label)
        ? 'Lowercase letters, digits, _ and -, starting with a letter.'
        : taken.includes(label)
          ? `${from} already leaves by ${label}: delete that edge first.`
          : null
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (label !== '' && error === null) onConnect(kind, label)
  }
  return (
    <Dialog
      open
      onClose={onClose}
      title={`Connect ${from} → ${to}`}
      actions={
        <Button variant="primary" type="submit" form="connect-edge" disabled={label === '' || error !== null}>
          Connect
        </Button>
      }
    >
      <form id="connect-edge" className="flows-form" onSubmit={submit}>
        {opens ? (
          <Segmented<EdgeKind>
            label="Edge"
            value={kind}
            onChange={(next) => {
              setKind(next)
              setLabel(next === 'branch' ? '' : (labelsOf(node, catalog).find((l) => !(l in (node?.next ?? {}))) ?? ''))
            }}
            options={[
              { value: 'branch', label: 'Opens a branch' },
              { value: 'next', label: 'Leaves after' },
            ]}
          />
        ) : null}
        <Field
          label={kind === 'branch' ? 'Branch name' : 'Outcome'}
          hint={
            kind === 'branch'
              ? `${to} is the branch's first node; its path comes back to ${from} by an edge.`
              : `The label ${from} leaves by; default catches every other.`
          }
          error={error}
        >
          {({ id, describedBy }) => (
            <>
              <Input
                id={id}
                aria-describedby={describedBy}
                value={label}
                list="connect-labels"
                autoFocus
                onChange={(event) => setLabel(event.target.value.trim())}
              />
              <datalist id="connect-labels">
                {offered.map((l) => (
                  <option key={l} value={l} />
                ))}
              </datalist>
            </>
          )}
        </Field>
        {offered.length > 0 ? (
          <div className="flows-chips">
            {offered.map((l) => (
              <Button key={l} size="sm" variant={l === label ? 'primary' : 'default'} onClick={() => setLabel(l)}>
                {l}
              </Button>
            ))}
          </div>
        ) : null}
      </form>
    </Dialog>
  )
}

const shortJson = (value: unknown) => {
  const text = JSON.stringify(value)
  return text === undefined ? '' : text.length > 120 ? `${text.slice(0, 117)}…` : text
}

function Change({ change }: { change: FlowChangeJson }) {
  return (
    <li className={`flows-change flows-change--${change.op}`}>
      <span className="flows-change__op">{change.op === 'add' ? '+' : change.op === 'remove' ? '−' : '~'}</span>
      <Mono>{change.path || '/'}</Mono>
      {change.op !== 'add' ? <code className="flows-change__before">{shortJson(change.before)}</code> : null}
      {change.op !== 'remove' ? <code className="flows-change__after">{shortJson(change.after)}</code> : null}
    </li>
  )
}

/** The plan as the server made it: its issue, its warnings, and what it changes against the latest version. */
export function PlanReport({ plan, stale }: { plan: FlowPlanJson | null; stale: boolean }) {
  if (!plan) return <Text muted>Planning…</Text>
  return (
    <Stack gap="sm">
      <div className="flows-plan-head">
        {plan.base ? <Badge mono>against v{plan.base.version}</Badge> : <Badge tone="info">first version</Badge>}
        {plan.issue ? (
          <Badge tone="danger" dot>
            invalid
          </Badge>
        ) : plan.unchanged ? (
          <Badge tone="idle">no change</Badge>
        ) : (
          <Badge tone="ok" dot>
            {plan.changes.length} change{plan.changes.length === 1 ? '' : 's'}
          </Badge>
        )}
        {stale ? (
          <Text as="span" small muted>
            updating…
          </Text>
        ) : null}
      </div>
      {plan.issue ? (
        <Banner tone="danger">
          <Mono>{plan.issue.path}</Mono> {plan.issue.reason}
        </Banner>
      ) : null}
      {plan.warnings.map((w) => (
        <Banner key={`${w.path} ${w.reason}`} tone="warn">
          <Mono>{w.path}</Mono> {w.reason}
        </Banner>
      ))}
      {plan.changes.length > 0 ? (
        <ul className="flows-changes" aria-label="Changes">
          {plan.changes.map((c) => (
            <Change key={`${c.op}:${c.path}`} change={c} />
          ))}
        </ul>
      ) : null}
    </Stack>
  )
}

/**
 * Apply a draft: the server's plan of it, then the apply (a person only, DR453) that stores it as the next version,
 * refused when another version was saved since `baseVersion` (DR325).
 */
export function PlanDialog({
  flowKey,
  document,
  baseVersion,
  title,
  onClose,
  onApplied,
}: {
  flowKey: string
  document: Doc
  baseVersion: number | null
  title: string
  onClose: () => void
  onApplied: (saved: FlowJson) => void
}) {
  const { plan, stale } = useFlowPlan(flowKey, document)
  const { apply } = useFlowWrites()
  const toast = useToast()
  const ready = plan !== null && !stale && plan.issue === null && !plan.unchanged
  return (
    <Dialog
      open
      wide
      onClose={onClose}
      title={title}
      subtitle="What applying stores, checked by the server the way `devrounds flow set` is."
      actions={
        <Button
          variant="primary"
          icon="check"
          disabled={!ready || apply.pending}
          onClick={() =>
            apply
              .write({ flow: flowKey, document, baseVersion })
              .then((saved) => {
                toast({ text: `Saved ${flowKey} v${saved.version}.`, tone: 'ok' })
                onApplied(saved)
              })
              // The refusal (DR325, DR453, DR101) shows in the dialog's error box.
              .catch(() => undefined)
          }
        >
          {plan?.base ? `Apply as v${plan.base.version + 1}` : 'Apply as v1'}
        </Button>
      }
    >
      <Stack gap="md">
        <PlanReport plan={plan} stale={stale} />
        <ErrorBox error={apply.error} />
      </Stack>
    </Dialog>
  )
}

/** The flow's versions, newest first; picking an older one plans re-applying it (a rollback makes a new version). */
export function VersionsDialog({
  flowKey,
  latest,
  onClose,
  onRolledBack,
}: {
  flowKey: string
  latest: FlowJson
  onClose: () => void
  onRolledBack: (saved: FlowJson) => void
}) {
  const versions = useFlowVersions(flowKey)
  const [picked, setPicked] = useState<number | null>(null)
  return (
    <Dialog open wide onClose={onClose} title={`${flowKey} versions`}>
      {picked === null ? (
        <Loading data={versions.data} error={versions.error}>
          <ul className="flows-versions">
            {(versions.data ?? []).map((v) => (
              <li key={v.version} className="flows-version">
                <Badge mono tone={v.version === latest.version ? 'info' : 'neutral'}>
                  v{v.version}
                </Badge>
                <Text as="span" small muted>
                  {v.createdBy} · <Time at={v.createdAt} /> · <Mono muted>{v.sha.slice(0, 10)}</Mono>
                </Text>
                {v.version === latest.version ? (
                  <Text as="span" small muted>
                    latest
                  </Text>
                ) : (
                  <Button size="sm" icon="undo-2" onClick={() => setPicked(v.version)}>
                    Roll back to v{v.version}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </Loading>
      ) : (
        <RollbackPlan
          flowKey={flowKey}
          version={picked}
          latest={latest}
          onBack={() => setPicked(null)}
          onRolledBack={onRolledBack}
        />
      )}
    </Dialog>
  )
}

function RollbackPlan({
  flowKey,
  version,
  latest,
  onBack,
  onRolledBack,
}: {
  flowKey: string
  version: number
  latest: FlowJson
  onBack: () => void
  onRolledBack: (saved: FlowJson) => void
}) {
  const old = useFlow(flowKey, version)
  const { plan, stale } = useFlowPlan(flowKey, old.data?.document ?? null)
  const { rollback } = useFlowWrites()
  const toast = useToast()
  const ready = plan !== null && !stale && plan.issue === null && !plan.unchanged
  return (
    <Stack gap="md">
      <Text>
        Rolling back stores v{version} again as v{latest.version + 1}; v{latest.version} stays in the history.
      </Text>
      <PlanReport plan={old.data ? plan : null} stale={stale} />
      <ErrorBox error={old.error ?? rollback.error} />
      <div className="flows-panel-actions">
        <Button variant="ghost" icon="arrow-left" onClick={onBack}>
          Versions
        </Button>
        <Button
          variant="primary"
          icon="undo-2"
          disabled={!ready || rollback.pending}
          onClick={() =>
            rollback
              .write({ flow: flowKey, version, baseVersion: latest.version })
              .then((saved) => {
                toast({ text: `Rolled ${flowKey} back to v${version} as v${saved.version}.`, tone: 'ok' })
                onRolledBack(saved)
              })
              .catch(() => undefined)
          }
        >
          Roll back to v{version}
        </Button>
      </div>
    </Stack>
  )
}
