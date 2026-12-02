import { useState } from 'react'
import type { ConventionsSummaryJson, ConventionsVersionJson } from '../../data/contract.ts'
import {
  useConventions,
  useConventionsDecision,
  useConventionsDiff,
  useConventionsVersion,
} from '../../data/resources.ts'
import { bySection, diffEntries } from '../../lib/conventions.ts'
import { when } from '../../lib/format.ts'
import type { Tone } from '../../lib/tones.ts'
import {
  Badge,
  Banner,
  Button,
  Card,
  Dialog,
  ErrorBox,
  Field,
  Loading,
  Mono,
  Section,
  Stack,
  Table,
  Text,
  Textarea,
  Toolbar,
  useToast,
} from '../../ui/index.ts'

type Rule = ConventionsVersionJson['document']['rules'][number]

const uniquePaths = (item: Pick<Rule, 'evidence'>): string[] => [...new Set(item.evidence.map((e) => e.path))]

// conventions/file.ts severities: a `block` rule fails the gate, a `warn` rule only reports.
const severityTone = (severity: string): Tone =>
  severity === 'block' ? 'danger' : severity === 'warn' ? 'warn' : 'idle'

function Evidence({ paths }: { paths: string[] }) {
  return (
    <Stack gap="xs">
      {paths.map((path) => (
        <Mono key={path} muted>
          {path}
        </Mono>
      ))}
    </Stack>
  )
}

function ActiveVersion() {
  const view = useConventionsVersion('active')
  const v = view.data
  return (
    <Loading data={v} error={view.error}>
      {v ? (
        <Section
          title={
            <>
              Version {v.version} <Badge tone="ok">active</Badge>
            </>
          }
          meta={
            <>
              Approved by {v.decidedBy} at {when(v.decidedAt)} · proposed by {v.proposedBy} for {v.task} · sha{' '}
              <Mono>{v.documentSha.slice(0, 12)}</Mono> · rendered into{' '}
              <Mono>{v.document.targets.map((t) => t.path).join(', ')}</Mono>
            </>
          }
        >
          {bySection(v.document.rules).map(([section, rules]) => (
            <Section key={section} level={3} title={section}>
              <Table>
                <thead>
                  <tr>
                    <th>Rule</th>
                    <th>Kind</th>
                    <th>Severity</th>
                    <th>Evidence</th>
                  </tr>
                </thead>
                <tbody>
                  {rules.map((r) => (
                    <tr key={r.key}>
                      <td>
                        <strong>{r.title}</strong> <Mono muted>{r.key}</Mono>
                        <Text as="div" muted>
                          {r.why}
                        </Text>
                      </td>
                      <td>
                        {r.check.kind}
                        {r.check.kind === 'job_type' ? (
                          <div>
                            <Mono muted>{r.check.enforced_by}</Mono>
                          </div>
                        ) : null}
                      </td>
                      <td>
                        {/* A stored document keeps what was proposed; an omitted severity is warn (conventions/file.ts). */}
                        <Badge tone={severityTone(r.severity ?? 'warn')}>{r.severity ?? 'warn'}</Badge>
                      </td>
                      <td>
                        <Evidence paths={uniquePaths(r)} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            </Section>
          ))}
          {v.document.rules.length === 0 ? <Text muted>No rules.</Text> : null}
          {bySection(v.document.facts ?? []).map(([section, facts]) => (
            <Section key={`fact ${section}`} level={3} title={`${section} · facts`}>
              <Table>
                <thead>
                  <tr>
                    <th>Fact</th>
                    <th>Evidence</th>
                  </tr>
                </thead>
                <tbody>
                  {facts.map((f) => (
                    <tr key={f.key}>
                      <td>
                        {f.text} <Mono muted>{f.key}</Mono>
                      </td>
                      <td>
                        <Evidence paths={uniquePaths(f)} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            </Section>
          ))}
        </Section>
      ) : null}
    </Loading>
  )
}

function Proposal({
  proposal,
  active,
}: {
  proposal: NonNullable<ConventionsSummaryJson['proposal']>
  active: number | null
}) {
  const diff = useConventionsDiff(proposal.version)
  const d = diff.data
  const entries = d ? diffEntries(d) : []
  const toast = useToast()
  const { decide, pending, error } = useConventionsDecision()
  const [rejecting, setRejecting] = useState(false)
  // The server answers DR310 for it (conventions/service.ts decide); the button says so before the click.
  const stale = proposal.basedOn !== active
  const approve = () =>
    decide({ version: proposal.version, decision: 'approve' }).then(
      () => toast({ text: `Conventions version ${proposal.version} is active.`, tone: 'ok' }),
      () => undefined,
    )
  return (
    <Section
      title={
        <>
          Proposal {proposal.version} <Badge tone="info">proposed</Badge>
        </>
      }
      meta={
        <>
          Proposed by {proposal.proposedBy} for {proposal.task} at {when(proposal.proposedAt)}, based on{' '}
          {proposal.basedOn === null ? 'no version' : `version ${proposal.basedOn}`}.
        </>
      }
    >
      {stale ? (
        <Banner tone="danger">
          Based on {proposal.basedOn === null ? 'no version' : `version ${proposal.basedOn}`}, but{' '}
          {active === null ? 'none' : `version ${active}`} is active, so it cannot be approved. Propose again from the
          active version, or reject this one.
        </Banner>
      ) : null}
      <Card padding="sm">
        <Stack gap="sm">
          <Text>
            Approving makes version {proposal.version} the active conventions in place of{' '}
            {active === null ? 'none' : `version ${active}`}. Only a person can decide; an agent's token is refused.
          </Text>
          <Toolbar label="Decide">
            <Button variant="ghost" icon="x" disabled={pending} onClick={() => setRejecting(true)}>
              Reject
            </Button>
            <Button
              variant="primary"
              icon="check"
              disabled={pending || stale}
              title={stale ? 'Not based on the active version' : undefined}
              onClick={approve}
            >
              Approve version {proposal.version}
            </Button>
          </Toolbar>
          <ErrorBox error={error} />
        </Stack>
      </Card>
      <RejectDialog version={rejecting ? proposal.version : null} onClose={() => setRejecting(false)} />
      <Loading data={d} error={diff.error}>
        {d ? (
          <>
            <Text muted>
              Against {d.against === null ? 'an empty document' : `version ${d.against}`}: {d.added.length} added,{' '}
              {d.removed.length} removed, {d.changed.length} changed.
            </Text>
            <Table>
              <thead>
                <tr>
                  <th>Change</th>
                  <th>Item</th>
                  <th>Severity</th>
                  <th>Fields</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((e) => (
                  <tr key={`${e.verb} ${e.key}`}>
                    <td>{e.blocking && e.verb !== 'added' ? <strong>{e.verb}</strong> : e.verb}</td>
                    <td>
                      {e.item} <Mono>{e.key}</Mono>
                    </td>
                    <td>{e.severity ? <Badge tone={severityTone(e.severity)}>{e.severity}</Badge> : null}</td>
                    <td>
                      <Mono muted>{e.fields.join(', ')}</Mono>
                    </td>
                  </tr>
                ))}
                {d.targets.added.map((path) => (
                  <tr key={`added target ${path}`}>
                    <td>added</td>
                    <td>
                      target <Mono>{path}</Mono>
                    </td>
                    <td />
                    <td />
                  </tr>
                ))}
                {d.targets.removed.map((path) => (
                  <tr key={`removed target ${path}`}>
                    <td>removed</td>
                    <td>
                      target <Mono>{path}</Mono>
                    </td>
                    <td />
                    <td />
                  </tr>
                ))}
                {d.reordered.map((list) => (
                  <tr key={`reordered ${list}`}>
                    <td>reordered</td>
                    <td>{list}</td>
                    <td />
                    <td />
                  </tr>
                ))}
              </tbody>
            </Table>
          </>
        ) : null}
      </Loading>
    </Section>
  )
}

/** One reason, kept on the rejected version; the server refuses a blank one (DR104). */
function RejectDialog({ version, onClose }: { version: number | null; onClose: () => void }) {
  const toast = useToast()
  const { decide, pending, error } = useConventionsDecision()
  const [reason, setReason] = useState('')
  const close = () => {
    setReason('')
    onClose()
  }
  const reject = () => {
    if (version === null) return
    decide({ version, decision: 'reject', reason }).then(
      () => {
        toast({ text: `Conventions proposal ${version} rejected.`, tone: 'ok' })
        close()
      },
      () => undefined,
    )
  }
  return (
    <Dialog
      open={version !== null}
      onClose={close}
      title={`Reject proposal ${version ?? ''}`}
      subtitle="The active version stays as it is."
      actions={
        <>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button variant="danger" disabled={pending || reason.trim() === ''} onClick={reject}>
            Reject
          </Button>
        </>
      }
    >
      <Stack>
        <Field label="Reason" hint="Kept with the rejected version.">
          {({ id, describedBy }) => (
            <Textarea
              id={id}
              aria-describedby={describedBy}
              value={reason}
              maxLength={2000}
              rows={3}
              onChange={(e) => setReason(e.target.value)}
            />
          )}
        </Field>
        <ErrorBox error={error} />
      </Stack>
    </Dialog>
  )
}

// Web writes since P5-T10; P5-T33 moved approve and reject here from the CLI hint. Deciding stays a human's: the
// server refuses an agent (DR453), whatever the page shows.
export function ConventionsPage() {
  const summary = useConventions()
  const s = summary.data
  return (
    <Loading data={s} error={summary.error}>
      <Stack gap="lg">
        {s?.proposal ? <Proposal proposal={s.proposal} active={s.active?.version ?? null} /> : null}
        {s?.active ? <ActiveVersion /> : null}
        {s && !s.active ? <Text muted>No active conventions version yet.</Text> : null}
      </Stack>
    </Loading>
  )
}
