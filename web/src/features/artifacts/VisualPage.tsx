import { useState } from 'react'
import type { BaselineJson, VisualTargetJson } from '../../data/contract.ts'
import { artifactSrc, useBaselineDecision, useVisual } from '../../data/resources.ts'
import { shortId } from '../../lib/format.ts'
import type { Tone } from '../../lib/tones.ts'
import {
  Badge,
  Button,
  Card,
  Dialog,
  EmptyState,
  ErrorBox,
  Field,
  Loading,
  Mono,
  Section,
  Segmented,
  Stack,
  Text,
  Textarea,
  Time,
  useToast,
} from '../../ui/index.ts'
import './VisualPage.css'

// Visual baselines (P4-T06 gate, P5-T22 screen): each target of `devrounds visual check` with the picture a check
// proposed beside the approved baseline it was compared with and their diff, so a person approves or rejects it here
// instead of with `devrounds visual approve|reject`. Approving is a human's (DR453); a rejection needs a reason.

const OUTCOME: Record<string, Tone> = { pass: 'ok', changed: 'danger', new: 'warn' }

const percent = (ratio: number | null) => (ratio === null ? '' : `${ratio} %`)
const engineOf = (b: BaselineJson) => `${b.engine.binary} ${b.engine.revision}`

function Picture({ label, id, note }: { label: string; id: string | null; note?: string }) {
  return (
    <figure className="vb-picture">
      <figcaption>
        <Text as="span" small muted>
          {label}
          {note ? ` · ${note}` : ''}
        </Text>
      </figcaption>
      {id ? (
        <a
          className="vb-picture__frame"
          href={artifactSrc(id)}
          target="_blank"
          rel="noreferrer"
          title={`Open ${label}`}
        >
          <img src={artifactSrc(id)} alt={label} loading="lazy" decoding="async" />
        </a>
      ) : (
        <div className="vb-picture__frame vb-picture__frame--none">
          <Text as="span" small muted>
            none: the target's first picture
          </Text>
        </div>
      )}
    </figure>
  )
}

function Proposal({
  target,
  proposal,
  onReject,
}: {
  target: VisualTargetJson
  proposal: BaselineJson
  onReject: (proposal: BaselineJson) => void
}) {
  const toast = useToast()
  const { decide, pending, error } = useBaselineDecision()
  // The baseline the check compared with, while it is still the approved one; a superseded one is not listed.
  const before = target.approved.find((b) => b.id === proposal.comparedTo) ?? null
  const approve = () =>
    decide({ id: proposal.id, decision: 'approve' }).then(
      () => toast({ text: `${target.key}: approved as the baseline for ${engineOf(proposal)}.`, tone: 'ok' }),
      () => undefined,
    )
  return (
    <Card className="vb-proposal">
      <div className="vb-proposal__head">
        <Badge tone={proposal.comparedTo === null ? 'warn' : 'danger'}>
          {proposal.comparedTo === null ? 'new' : 'changed'}
        </Badge>
        <Text as="span" small muted>
          {proposal.diffRatio === null
            ? 'no approved baseline to compare with'
            : `${percent(proposal.diffRatio)} of pixels differ`}
          {' · '}
          {engineOf(proposal)} · run{' '}
          <a href={`#/runs/${proposal.run}`}>
            <Mono>{shortId(proposal.run)}</Mono>
          </a>{' '}
          · <Time at={proposal.createdAt} />
        </Text>
        <div className="vb-proposal__actions">
          <Button size="sm" variant="ghost" icon="x" disabled={pending} onClick={() => onReject(proposal)}>
            Reject
          </Button>
          <Button size="sm" variant="primary" icon="check" disabled={pending} onClick={approve}>
            Approve
          </Button>
        </div>
      </div>
      <ErrorBox error={error} />
      <div className="vb-compare">
        <Picture label="Proposed" id={proposal.artifact} />
        <Picture label="Approved" id={before?.artifact ?? null} note={before ? engineOf(before) : undefined} />
        {proposal.diff ? <Picture label="Diff" id={proposal.diff} note="changed pixels in red" /> : null}
      </div>
    </Card>
  )
}

function Target({ target, onReject }: { target: VisualTargetJson; onReject: (p: BaselineJson) => void }) {
  const spec = target.spec
  return (
    <Section
      level={3}
      title={
        <>
          <Mono>{target.key}</Mono>{' '}
          {target.last ? (
            <Badge tone={OUTCOME[target.last.outcome] ?? 'neutral'} dot>
              {target.last.outcome}
            </Badge>
          ) : null}
        </>
      }
      meta={
        <>
          {spec.kind} <Mono>{spec.ref}</Mono> · {spec.width} × {spec.height} · {spec.theme}
          {spec.fullPage ? ' · full page' : ''} · threshold {target.threshold} %
          {target.last ? (
            <>
              {' · last check '}
              <Time at={target.last.at} />
              {target.last.ratio === null ? '' : `, ${percent(target.last.ratio)}`}
            </>
          ) : null}
        </>
      }
    >
      <Stack>
        {target.proposed.map((p) => (
          <Proposal key={p.id} target={target} proposal={p} onReject={onReject} />
        ))}
        {target.approved.length > 0 ? (
          <div className="vb-approved">
            {target.approved.map((b) => (
              <Picture
                key={b.id}
                label={`Approved for ${engineOf(b)}`}
                id={b.artifact}
                note={b.decidedAt ? `on ${b.decidedAt.slice(0, 10)}` : undefined}
              />
            ))}
          </div>
        ) : target.proposed.length === 0 ? (
          <Text small muted>
            No approved baseline yet.
          </Text>
        ) : null}
      </Stack>
    </Section>
  )
}

function RejectDialog({ proposal, onClose }: { proposal: BaselineJson | null; onClose: () => void }) {
  const toast = useToast()
  const { decide, pending, error } = useBaselineDecision()
  const [reason, setReason] = useState('')
  const close = () => {
    setReason('')
    onClose()
  }
  const reject = () => {
    if (!proposal) return
    decide({ id: proposal.id, decision: 'reject', reason }).then(
      () => {
        toast({ text: `${proposal.target}: proposal rejected.`, tone: 'ok' })
        close()
      },
      () => undefined,
    )
  }
  return (
    <Dialog
      open={proposal !== null}
      onClose={close}
      title={`Reject the picture of ${proposal?.target ?? ''}`}
      subtitle="The check stays red until a new picture is approved."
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
        <Field label="Reason" hint="Kept with the proposal; the run that made it reads it.">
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

/** The visual gate's targets; proposals first, each beside the baseline it was compared with. */
export function VisualPage({ filters }: { filters: URLSearchParams }) {
  const visual = useVisual()
  const [rejecting, setRejecting] = useState<BaselineJson | null>(null)
  const targets = visual.data?.targets ?? []
  const open = targets.filter((t) => t.proposed.length > 0)
  const show = filters.get('show') === 'all' || open.length === 0 ? 'all' : 'open'
  const shown = show === 'open' ? open : [...open, ...targets.filter((t) => t.proposed.length === 0)]
  const pick = (value: 'open' | 'all') => {
    location.hash = value === 'all' ? '#/visual?show=all' : '#/visual'
  }
  return (
    <Loading data={visual.data} error={visual.error}>
      {targets.length === 0 ? (
        <EmptyState
          art="document"
          title="Nenhuma tela comparada ainda"
          text="Quando um gate visual roda, cada tela aparece aqui com o print novo ao lado do aprovado, para você aceitar ou recusar."
          action={{ label: 'Ver gates', icon: 'shield-check', href: '#/gates' }}
        />
      ) : (
        <Stack>
          <Segmented
            label="Visual targets"
            value={show}
            onChange={pick}
            options={[
              { value: 'open', label: 'Waiting for a person', count: open.length },
              { value: 'all', label: 'All targets', count: targets.length },
            ]}
          />
          {shown.map((t) => (
            <Target key={t.key} target={t} onReject={setRejecting} />
          ))}
        </Stack>
      )}
      <RejectDialog proposal={rejecting} onClose={() => setRejecting(null)} />
    </Loading>
  )
}
