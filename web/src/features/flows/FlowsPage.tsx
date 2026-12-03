import { type FormEvent, useState } from 'react'
import { useFlows } from '../../data/resources.ts'
import {
  Badge,
  Button,
  Dialog,
  EmptyState,
  Field,
  Input,
  ListCard,
  Loading,
  Stack,
  Text,
  Time,
} from '../../ui/index.ts'
import { FlowEditor } from './FlowEditor.tsx'
import { flowsHref } from './flows.ts'
import './flows.css'

const FLOW_KEY = /^[a-z][a-z0-9-]{0,99}$/

/**
 * Flows (P5 design §2.3 row 41, cx-env canvas App.tsx): the project's flows, and one open as a graph (`?flow=`) to
 * build (plan, apply, roll back) or to observe a run of (`?mode=observe&run=`). The open flow takes the whole main
 * column: its canvas, palette and inspector need the width (P5 design §3 call 9).
 */
export function FlowsPage({ filters }: { filters: URLSearchParams }) {
  const open = filters.get('flow')
  if (open) return <FlowEditor key={open} flowKey={open} filters={filters} />
  return <FlowList filters={filters} />
}

function FlowList({ filters }: { filters: URLSearchParams }) {
  const flows = useFlows()
  const [creating, setCreating] = useState(false)
  const rows = flows.data ?? []
  const newFlow = (
    <Button icon="plus" variant="primary" onClick={() => setCreating(true)}>
      New flow
    </Button>
  )
  return (
    <Stack>
      <div className="flows-head">
        <Text muted>
          A flow is a versioned graph of jobs, waits and decisions. Open one to edit it or to watch its runs.
        </Text>
        {newFlow}
      </div>
      <Loading data={flows.data} error={flows.error}>
        {rows.length === 0 ? (
          <EmptyState
            art="flow"
            title="Nenhum flow ainda"
            text="Um flow encadeia jobs, esperas e decisões para levar uma tarefa do início ao fim sem você empurrar."
            action={{ label: 'Novo flow', icon: 'plus', onClick: () => setCreating(true) }}
          />
        ) : (
          <Stack gap="sm" as="ul">
            {rows.map((f) => (
              <li key={f.key}>
                <ListCard
                  href={flowsHref(filters, { flow: f.key })}
                  status={{
                    tone: f.running > 0 ? 'info' : 'idle',
                    live: f.running > 0,
                    label: f.running > 0 ? 'running' : 'idle',
                  }}
                  title={
                    <>
                      {f.key} <Badge mono>v{f.version}</Badge>
                    </>
                  }
                  meta={
                    <>
                      {f.running > 0 ? `${f.running} running · ` : ''}saved <Time at={f.createdAt} />
                    </>
                  }
                />
              </li>
            ))}
          </Stack>
        )}
      </Loading>
      <NewFlowDialog
        open={creating}
        taken={rows.map((f) => f.key)}
        onClose={() => setCreating(false)}
        onCreate={(key) => {
          setCreating(false)
          location.hash = flowsHref(filters, { flow: key })
        }}
      />
    </Stack>
  )
}

// A new flow is only a draft in the editor until its first apply stores version 1.
function NewFlowDialog({
  open,
  taken,
  onClose,
  onCreate,
}: {
  open: boolean
  taken: string[]
  onClose: () => void
  onCreate: (key: string) => void
}) {
  const [key, setKey] = useState('')
  const error =
    key === ''
      ? null
      : !FLOW_KEY.test(key)
        ? 'Lowercase letters, digits and dashes, starting with a letter.'
        : taken.includes(key)
          ? `${key} exists: open it from the list.`
          : null
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (key !== '' && error === null) onCreate(key)
  }
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="New flow"
      actions={
        <Button variant="primary" type="submit" form="new-flow" disabled={key === '' || error !== null}>
          Open the editor
        </Button>
      }
    >
      <form id="new-flow" className="flows-form" onSubmit={submit}>
        <Field label="Key" hint="Runs and triggers name the flow by it." error={error}>
          {({ id, describedBy }) => (
            <Input
              id={id}
              aria-describedby={describedBy}
              value={key}
              invalid={error !== null}
              placeholder="ship-docs"
              onChange={(event) => setKey(event.target.value.trim())}
            />
          )}
        </Field>
      </form>
    </Dialog>
  )
}
