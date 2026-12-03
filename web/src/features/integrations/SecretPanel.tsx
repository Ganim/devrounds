import { useState } from 'react'
import type { SecretJson } from '../../data/contract.ts'
import type { ApiError } from '../../data/http.ts'
import { getProject } from '../../data/prefs.ts'
import {
  type GrantSubject,
  type SecretScope,
  useProviders,
  useSecrets,
  useSecretUses,
  useVaultAction,
} from '../../data/resources.ts'
import { shortId } from '../../lib/format.ts'
import {
  Button,
  EmptyState,
  Field,
  Input,
  KeyValues,
  Loading,
  Mono,
  Section,
  Select,
  Stack,
  Table,
  Text,
  Time,
  useToast,
} from '../../ui/index.ts'
import { parseSecretId } from './integrations.ts'
import { SecretValueDialog } from './SecretValueDialog.tsx'
import './integrations.css'

const failText = (err: ApiError) => `${err.code} ${err.message}${err.hint ? ` ${err.hint}` : ''}`

// One secret beside the vault list: its metadata, who may read it and every read of it. Rotate stores a new version
// (the value typed in a dialog, never shown); remove overwrites the ciphertext and keeps grants and uses as history.
export function SecretPanel({ secretId }: { secretId: string }) {
  const secrets = useSecrets()
  const wanted = parseSecretId(secretId)
  const s = wanted
    ? secrets.data?.find(
        (c) => c.name === wanted.name && c.environment === wanted.environment && c.project === wanted.project,
      )
    : undefined
  return (
    <Loading data={secrets.data} error={secrets.error}>
      {s ? (
        <Body key={secretId} secret={s} />
      ) : (
        <EmptyState
          size="section"
          art="key"
          title="Segredo não encontrado"
          text="Ele foi apagado ou pertence a outro escopo."
          action={{ label: 'Ver cofre', href: '#/vault' }}
        />
      )}
    </Loading>
  )
}

function Body({ secret: s }: { secret: SecretJson }) {
  const scope: SecretScope = { project: s.project, environment: s.environment }
  const [rotating, setRotating] = useState(false)
  const vault = useVaultAction()
  const toast = useToast()
  const remove = () =>
    vault.run({ verb: 'remove', name: s.name, scope }).then(
      () => {
        toast({ text: `Removed ${s.name}.`, tone: 'ok' })
        location.hash = '#/vault'
      },
      (err: ApiError) => toast({ text: failText(err), tone: 'danger' }),
    )
  return (
    <Stack gap="lg">
      <Section
        title={<Mono>{s.name}</Mono>}
        meta={`${s.project === null ? 'tenant-wide' : `project ${s.project}`} · ${s.environment}`}
        actions={
          <span className="int-badges">
            <Button size="sm" icon="key-round" onClick={() => setRotating(true)}>
              Rotate
            </Button>
            <Button
              size="sm"
              variant="danger"
              icon="trash-2"
              confirm="Remove for good?"
              disabled={vault.pending}
              onClick={remove}
            >
              Remove
            </Button>
          </span>
        }
      />
      <KeyValues
        label="Secret"
        items={[
          { key: 'version', label: 'Version', value: String(s.version) },
          { key: 'kind', label: 'Kind', value: s.kind },
          {
            key: 'created',
            label: 'Set',
            value: (
              <>
                by {s.createdBy} <Time at={s.createdAt} />
              </>
            ),
          },
          {
            key: 'rotated',
            label: 'Rotated',
            value: s.rotatedAt ? (
              <>
                by {s.rotatedBy} <Time at={s.rotatedAt} />
              </>
            ) : (
              ''
            ),
          },
          { key: 'used', label: 'Last used', value: s.lastUsedAt ? <Time at={s.lastUsedAt} /> : 'never' },
          { key: 'value', label: 'Value', value: <Text muted>write-only, never shown</Text> },
        ]}
      />
      <Grants secret={s} scope={scope} />
      <Uses secret={s} scope={scope} />
      <SecretValueDialog
        open={rotating}
        target={{ name: s.name, scope, exists: true }}
        project={getProject()}
        onClose={() => setRotating(false)}
      />
    </Stack>
  )
}

type SubjectKind = 'provider' | 'jobType' | 'member'

function Grants({ secret, scope }: { secret: SecretJson; scope: SecretScope }) {
  const vault = useVaultAction()
  const providers = useProviders()
  const toast = useToast()
  const [kind, setKind] = useState<SubjectKind>('provider')
  const [subject, setSubject] = useState('')
  const providerIds = (providers.data?.providers ?? []).map((p) => p.provider)
  const chosen = kind === 'provider' ? subject || providerIds[0] || '' : subject.trim()
  const subjectOf = (k: string, value: string): GrantSubject =>
    k === 'provider'
      ? { provider: value }
      : k === 'job_type' || k === 'jobType'
        ? { jobType: { project: secret.project ?? getProject(), key: value } }
        : { member: value }
  const act = (verb: 'grant' | 'revoke', subjectInput: GrantSubject, label: string) =>
    vault.run({ verb, name: secret.name, scope, subject: subjectInput }).then(
      () => {
        toast({ text: `${verb === 'grant' ? 'Granted' : 'Revoked'} ${secret.name} ${label}.`, tone: 'ok' })
        if (verb === 'grant') setSubject('')
      },
      (err: ApiError) => toast({ text: failText(err), tone: 'danger' }),
    )
  return (
    <Section title="Grants" level={3} meta="Who may read the value: a provider's calls, a job type's runs or a member.">
      {secret.grants.length === 0 ? (
        <Text muted>No grant: nothing can read it yet.</Text>
      ) : (
        <Table dense>
          <thead>
            <tr>
              <th>Subject</th>
              <th>Granted</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {secret.grants.map((g) => (
              <tr key={`${g.kind}:${g.subject}`}>
                <td>
                  <Text as="span" muted>
                    {g.kind.replace('_', ' ')}{' '}
                  </Text>
                  <Mono>{g.subject}</Mono>
                </td>
                <td>
                  by {g.createdBy} <Time at={g.createdAt} />
                </td>
                <td>
                  <Button
                    size="sm"
                    variant="ghost"
                    confirm="Revoke?"
                    disabled={vault.pending}
                    onClick={() => act('revoke', subjectOf(g.kind, g.subject), `from ${g.subject}`)}
                  >
                    Revoke
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      <form
        className="int-row"
        onSubmit={(event) => {
          event.preventDefault()
          if (chosen !== '') void act('grant', subjectOf(kind, chosen), `to ${chosen}`)
        }}
      >
        <Field label="Grant to">
          {({ id }) => (
            <Select
              id={id}
              size="sm"
              value={kind}
              onChange={(event) => {
                setKind(event.target.value as SubjectKind)
                setSubject('')
              }}
              options={[
                { value: 'provider', label: 'Provider' },
                { value: 'jobType', label: `Job type of ${secret.project ?? getProject()}` },
                { value: 'member', label: 'Member' },
              ]}
            />
          )}
        </Field>
        <Field label={kind === 'provider' ? 'Provider' : kind === 'jobType' ? 'Job type key' : 'Member name'}>
          {({ id }) =>
            kind === 'provider' ? (
              <Select
                id={id}
                size="sm"
                value={chosen}
                onChange={(event) => setSubject(event.target.value)}
                options={providerIds.map((p) => ({ value: p, label: p }))}
              />
            ) : (
              <Input id={id} spellCheck={false} value={subject} onChange={(event) => setSubject(event.target.value)} />
            )
          }
        </Field>
        <Button type="submit" size="sm" variant="primary" disabled={vault.pending || chosen === ''}>
          Grant
        </Button>
      </form>
    </Section>
  )
}

function Uses({ secret, scope }: { secret: SecretJson; scope: SecretScope }) {
  const uses = useSecretUses(secret.name, scope)
  const rows = uses.data ?? []
  return (
    <Section title="Reads" level={3} meta="Every resolution of the value, newest first (the last 50).">
      <Loading data={uses.data} error={uses.error}>
        {rows.length === 0 ? (
          <Text muted>Never read.</Text>
        ) : (
          <Table dense>
            <thead>
              <tr>
                <th>When</th>
                <th>Version</th>
                <th>By</th>
                <th>Tool</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((u) => (
                // A use has no id of its own; one reader reads a version once per run start or tool call.
                <tr key={`${u.at}:${u.version}:${u.run ?? u.member}:${u.tool}`}>
                  <td>
                    <Time at={u.at} />
                  </td>
                  <td>v{u.version}</td>
                  <td>
                    {u.run ? (
                      <a href={`#/runs/${u.run}`}>
                        run <Mono>{shortId(u.run)}</Mono>
                      </a>
                    ) : u.member ? (
                      `member ${u.member}`
                    ) : (
                      ''
                    )}
                    {u.task ? <Text as="span" muted>{` ${u.task}`}</Text> : null}
                  </td>
                  <td>{u.provider ? <Mono>{`${u.provider}${u.tool ? ` ${u.tool}` : ''}`}</Mono> : 'run env'}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Loading>
    </Section>
  )
}
