import { Fragment, useState } from 'react'
import type { HubCallJson } from '../../data/contract.ts'
import { useHubCalls } from '../../data/resources.ts'
import { shortId } from '../../lib/format.ts'
import {
  Badge,
  Button,
  CodeBlock,
  EmptyState,
  Field,
  IconButton,
  Input,
  Loading,
  Mono,
  Select,
  Stack,
  Table,
  Text,
  Time,
  Toolbar,
} from '../../ui/index.ts'
import type { SettingsSectionProps } from '../../ui/v2/settings.tsx'
import { outcomeTone, riskTone } from './integrations.ts'
import './integrations.css'

const OUTCOMES = [
  { value: '', label: 'any' },
  { value: 'ok', label: 'ok' },
  { value: 'error', label: 'error' },
  { value: 'refused', label: 'refused' },
]
const PAGE = 100
const MAX = 500

// The hub's audit (GET /api/hub/calls, `devrounds hub calls`), newest first: every tool call that reached the tenant,
// refused and failed ones included. A row holds what was asked and sent, never a value: each argument's SHA-256 and
// length (URLs keep their host and path), the provider's requests without query, and the error with vault values
// redacted. Filters live in the hash (#/hub-calls?tool=...&outcome=refused), so a filtered audit is a link.
export function HubCallsPage({ filters }: { filters: URLSearchParams }) {
  const [limit, setLimit] = useState(PAGE)
  const [open, setOpen] = useState<string | null>(null)
  const query = new URLSearchParams()
  for (const name of ['tool', 'task', 'run', 'outcome']) {
    const value = filters.get(name)
    if (value) query.set(name, value)
  }
  query.set('limit', String(limit))
  const calls = useHubCalls(query)
  const filter = (name: string, value: string) => {
    const next = new URLSearchParams(filters)
    if (value) next.set(name, value)
    else next.delete(name)
    location.hash = `#/hub-calls${next.size > 0 ? `?${next}` : ''}`
  }
  const text = (name: string, label: string, placeholder: string) => (
    <Field label={label}>
      {({ id }) => (
        <Input
          id={id}
          key={filters.get(name) ?? ''}
          defaultValue={filters.get(name) ?? ''}
          placeholder={placeholder}
          spellCheck={false}
          onKeyDown={(e) => e.key === 'Enter' && filter(name, e.currentTarget.value.trim())}
          onBlur={(e) => filter(name, e.currentTarget.value.trim())}
        />
      )}
    </Field>
  )
  const rows = calls.data?.calls ?? []
  return (
    <Stack>
      <Toolbar label="Hub call filters">
        {text('tool', 'Tool', 'any')}
        {text('task', 'Task', 'any')}
        {text('run', 'Run id', 'any')}
        <Field label="Outcome">
          {({ id }) => (
            <Select
              id={id}
              options={OUTCOMES}
              value={filters.get('outcome') ?? ''}
              onChange={(e) => filter('outcome', e.target.value)}
            />
          )}
        </Field>
      </Toolbar>
      <Loading data={calls.data} error={calls.error}>
        {rows.length === 0 ? (
          filters.size > 0 ? (
            <EmptyState
              kind="filtered"
              title="Nenhuma chamada com esses filtros"
              action={{ label: 'Limpar filtros', icon: 'x', href: '#/hub-calls' }}
            />
          ) : (
            <EmptyState
              art="plug"
              title="Nenhuma chamada ainda"
              text="Toda vez que um agente ou esta tela usa uma integração, a chamada fica registrada aqui para auditoria."
              action={{ label: 'Ver integrações', icon: 'plug', href: '#/integrations' }}
            />
          )
        ) : (
          <Stack gap="sm">
            <Table dense>
              <thead>
                <tr>
                  <th>When</th>
                  <th>Tool</th>
                  <th>Outcome</th>
                  <th>By</th>
                  <th>Took</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {rows.map((c) => (
                  <Fragment key={c.id}>
                    <tr>
                      <td>
                        <Time at={c.at} />
                      </td>
                      <td>
                        <Mono>{c.tool}</Mono> <Badge tone={riskTone(c.risk)}>{c.risk ?? 'unknown'}</Badge>
                      </td>
                      <td>
                        <Badge tone={outcomeTone(c.outcome)} dot>
                          {c.outcome}
                          {c.errorCode ? ` ${c.errorCode}` : ''}
                        </Badge>
                      </td>
                      <td>
                        <Caller call={c} />
                      </td>
                      <td>{c.durationMs} ms</td>
                      <td>
                        <IconButton
                          icon={open === c.id ? 'chevron-down' : 'chevron-right'}
                          label={open === c.id ? 'Hide details' : 'Show details'}
                          size="sm"
                          variant="ghost"
                          onClick={() => setOpen(open === c.id ? null : c.id)}
                        />
                      </td>
                    </tr>
                    {open === c.id ? (
                      <tr>
                        <td colSpan={6}>
                          <Details call={c} />
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                ))}
              </tbody>
            </Table>
            {rows.length >= limit && limit < MAX ? (
              <div className="int-row">
                <Button size="sm" onClick={() => setLimit(Math.min(MAX, limit + PAGE))}>
                  Show {PAGE} more
                </Button>
              </div>
            ) : null}
          </Stack>
        )}
      </Loading>
    </Stack>
  )
}

function Caller({ call: c }: { call: HubCallJson }) {
  if (c.run === null) return <Text as="span">{`${c.member} (web)`}</Text>
  return (
    <>
      <a href={`#/runs/${c.run}`}>
        run <Mono>{shortId(c.run)}</Mono>
      </a>
      {c.task ? (
        <>
          {' '}
          <a href={`#/board/${encodeURIComponent(c.task)}`}>
            <Mono>{c.task}</Mono>
          </a>
        </>
      ) : null}
      <Text as="span" muted>{` on ${c.machine ?? '?'}`}</Text>
    </>
  )
}

function Details({ call: c }: { call: HubCallJson }) {
  const args = Object.entries(c.argsDigest)
  return (
    <div className="int-form">
      <Text small muted>
        Arguments are kept as a digest only: the SHA-256 and length of each value.
      </Text>
      {args.length === 0 ? (
        <Text small>No arguments.</Text>
      ) : (
        <Table dense>
          <thead>
            <tr>
              <th>Argument</th>
              <th>SHA-256</th>
              <th>Length</th>
            </tr>
          </thead>
          <tbody>
            {args.map(([name, digest]) => (
              <tr key={name}>
                <td>
                  <Mono>{name}</Mono>
                </td>
                <td className="int-wrap">
                  <Mono muted>{digest.sha256.slice(0, 16)}</Mono>
                  {digest.url ? <Text as="span">{` ${digest.url}`}</Text> : null}
                </td>
                <td>{digest.length}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      {c.requests.length > 0 ? (
        <CodeBlock>
          {c.requests.map((r) => `${r.method} ${r.url} ${r.status ?? 'no answer'} ${r.ms} ms`).join('\n')}
        </CodeBlock>
      ) : (
        <Text small muted>
          No request left the control plane.
        </Text>
      )}
      {c.errorCode ? (
        <CodeBlock tone={outcomeTone(c.outcome)}>
          {`${c.errorCode} ${c.errorData ? JSON.stringify(c.errorData, null, 2) : ''}`}
        </CodeBlock>
      ) : null}
    </div>
  )
}

// Configurações › Registros › Chamadas do hub (P5 IA spec §4): the audit above, its filters kept in the hash's query.
// P5-T72 redraws it.
export function HubCallsSection({ query }: SettingsSectionProps) {
  return <HubCallsPage filters={query} />
}

export function HubCallsBadge() {
  return null
}
