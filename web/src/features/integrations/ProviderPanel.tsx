import { useState } from 'react'
import type { ProviderJson, SecretJson } from '../../data/contract.ts'
import type { ApiError } from '../../data/http.ts'
import { getProject } from '../../data/prefs.ts'
import { useProviderSettings, useProviders, useSecrets, useVaultAction } from '../../data/resources.ts'
import {
  Badge,
  Banner,
  Button,
  EmptyState,
  Field,
  Input,
  KeyValues,
  Loading,
  Mono,
  Section,
  Stack,
  Table,
  Text,
  Time,
  Toggle,
  useToast,
} from '../../ui/index.ts'
import {
  configChanges,
  grantedTo,
  outcomeTone,
  providerSecretOf,
  providerState,
  riskTone,
  secretIdOf,
} from './integrations.ts'
import { type SecretTarget, SecretValueDialog } from './SecretValueDialog.tsx'
import './integrations.css'

// One provider beside the list: on or off, its settings, the vault secrets it reads (set, rotated and granted from
// here), and its tools with their risk. Every change is a human member's (DR453 otherwise), as with the CLI.
export function ProviderPanel({ providerId }: { providerId: string }) {
  const providers = useProviders()
  const p = providers.data?.providers.find((candidate) => candidate.provider === providerId)
  return (
    <Loading data={providers.data} error={providers.error}>
      {p ? (
        <Stack gap="lg">
          <Section title={<Mono>{p.provider}</Mono>} meta={`${p.engine} · v${p.version}`} />
          <Readiness provider={p} />
          <KeyValues
            label="Provider"
            items={[
              { key: 'engine', label: 'Engine', value: p.engine },
              { key: 'runs', label: 'Runs in', value: p.where },
              { key: 'capabilities', label: 'Capabilities', value: p.capabilities.join(', ') },
              {
                key: 'calls',
                label: 'Calls in 24 h',
                value: `${p.calls24h}${p.errors24h > 0 ? ` (${p.errors24h} not ok)` : ''}`,
              },
              {
                key: 'last',
                label: 'Last call',
                value: p.lastCall ? (
                  <>
                    <Mono>{p.lastCall.tool}</Mono>{' '}
                    <Badge tone={outcomeTone(p.lastCall.outcome)}>
                      {p.lastCall.outcome}
                      {p.lastCall.errorCode ? ` ${p.lastCall.errorCode}` : ''}
                    </Badge>{' '}
                    <Time at={p.lastCall.at} />
                  </>
                ) : (
                  ''
                ),
              },
            ]}
          />
          <Settings key={`${p.provider}:${JSON.stringify(p.config)}:${p.enabled}`} provider={p} />
          <Secrets provider={p} />
          <Tools provider={p} />
        </Stack>
      ) : (
        <EmptyState
          size="section"
          art="plug"
          title="Integração não encontrada"
          text={`Esta instalação não tem a integração ${providerId}.`}
          action={{ label: 'Ver integrações', href: '#/integrations' }}
        />
      )}
    </Loading>
  )
}

function Readiness({ provider }: { provider: ProviderJson }) {
  const state = providerState(provider)
  if (state.tone === 'ok') return null
  return (
    <Banner tone={state.tone === 'idle' ? 'neutral' : state.tone}>
      {!provider.enabled
        ? 'Disabled: every call to its tools is refused (DR315).'
        : provider.missingSecrets.length > 0
          ? `Its tools cannot run until ${provider.missingSecrets.join(', ')} is set and granted to ${provider.provider}.`
          : provider.notReady !== null
            ? `Not ready: ${provider.notReady}.`
            : 'Its last call failed; the hub calls page shows the error.'}
    </Banner>
  )
}

const failText = (err: ApiError) => `${err.code} ${err.message}${err.hint ? ` ${err.hint}` : ''}`

// The settings a tenant may give the provider: names and addresses only (no secret ever goes here). A field left
// empty or equal to its default is not stored, so the provider's default applies.
function Settings({ provider }: { provider: ProviderJson }) {
  const settings = useProviderSettings()
  const toast = useToast()
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      provider.configFields.map((field) => {
        const stored = provider.config[field]
        return [field, stored === undefined || stored === provider.defaults[field] ? '' : String(stored)]
      }),
    ),
  )
  const save = (input: { enabled?: boolean; config?: Record<string, unknown> }, done: string) =>
    settings.save({ engine: provider.engine, provider: provider.provider, ...input }).then(
      () => toast({ text: done, tone: 'ok' }),
      (err: ApiError) => toast({ text: failText(err), tone: 'danger' }),
    )
  return (
    <Section title="Settings" level={3}>
      <div className="int-form">
        <Toggle
          label="Enabled"
          checked={provider.enabled}
          disabled={settings.pending}
          onChange={(enabled) => save({ enabled }, `${provider.provider} ${enabled ? 'enabled' : 'disabled'}.`)}
        />
        {provider.configFields.length === 0 ? (
          <Text muted>No settings.</Text>
        ) : (
          <form
            className="int-form"
            onSubmit={(event) => {
              event.preventDefault()
              void save(
                { config: configChanges(provider.configFields, provider.defaults, values) },
                `Saved the settings of ${provider.provider}.`,
              )
            }}
          >
            {provider.configFields.map((field) => (
              <Field
                key={field}
                label={field}
                hint={
                  provider.defaults[field] === undefined ? undefined : `Default ${String(provider.defaults[field])}`
                }
              >
                {({ id, describedBy }) => (
                  <Input
                    id={id}
                    aria-describedby={describedBy}
                    spellCheck={false}
                    placeholder={provider.defaults[field] === undefined ? '' : String(provider.defaults[field])}
                    value={values[field] ?? ''}
                    onChange={(event) => setValues({ ...values, [field]: event.target.value })}
                  />
                )}
              </Field>
            ))}
            <div className="int-row">
              <Button type="submit" size="sm" variant="primary" disabled={settings.pending}>
                Save settings
              </Button>
            </div>
          </form>
        )}
      </div>
    </Section>
  )
}

// The vault secrets the manifest names, as a call from this project would resolve them: the project's own, else the
// tenant-wide one. The value is never read back; a row shows only whether it is set, its version and its grant.
function Secrets({ provider }: { provider: ProviderJson }) {
  const secrets = useSecrets()
  const vault = useVaultAction()
  const toast = useToast()
  const [target, setTarget] = useState<SecretTarget>(null)
  const project = getProject()
  if (provider.secrets.length === 0) return null
  const grant = (secret: SecretJson) =>
    vault
      .run({
        verb: 'grant',
        name: secret.name,
        scope: { project: secret.project, environment: secret.environment },
        subject: { provider: provider.provider },
      })
      .then(
        () => toast({ text: `Granted ${secret.name} to ${provider.provider}.`, tone: 'ok' }),
        (err: ApiError) => toast({ text: failText(err), tone: 'danger' }),
      )
  return (
    <Section title="Secrets" level={3}>
      <Loading data={secrets.data} error={secrets.error}>
        <Table dense>
          <thead>
            <tr>
              <th>Name</th>
              <th>State</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {provider.secrets.map((name) => {
              const secret = providerSecretOf(secrets.data ?? [], name, project)
              const granted = secret !== null && grantedTo(secret, provider.provider)
              return (
                <tr key={name}>
                  <td>
                    {secret ? (
                      <a href={`#/vault/${encodeURIComponent(secretIdOf(secret))}`}>
                        <Mono>{name}</Mono>
                      </a>
                    ) : (
                      <Mono>{name}</Mono>
                    )}
                  </td>
                  <td>
                    {secret === null ? (
                      <Badge tone="warn">not set</Badge>
                    ) : (
                      <span className="int-badges">
                        <Badge tone={granted ? 'ok' : 'warn'} dot>
                          {granted ? 'granted' : 'not granted'}
                        </Badge>
                        <Badge>
                          v{secret.version} {secret.project === null ? 'tenant-wide' : secret.project}
                        </Badge>
                      </span>
                    )}
                  </td>
                  <td>
                    <span className="int-badges">
                      <Button
                        size="sm"
                        icon="key-round"
                        onClick={() =>
                          setTarget({
                            name,
                            scope: { project: secret?.project ?? null, environment: 'default' },
                            exists: secret !== null,
                          })
                        }
                      >
                        {secret ? 'Rotate' : 'Set'}
                      </Button>
                      {secret && !granted ? (
                        <Button size="sm" variant="primary" disabled={vault.pending} onClick={() => grant(secret)}>
                          Grant to {provider.provider}
                        </Button>
                      ) : null}
                    </span>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </Table>
      </Loading>
      <SecretValueDialog open={target !== null} target={target} project={project} onClose={() => setTarget(null)} />
    </Section>
  )
}

function Tools({ provider }: { provider: ProviderJson }) {
  return (
    <Section
      title="Tools"
      level={3}
      meta="A job type's hub block names the families and the highest risk its runs use."
    >
      <Table dense>
        <thead>
          <tr>
            <th>Tool</th>
            <th>Risk</th>
            <th>What it does</th>
          </tr>
        </thead>
        <tbody>
          {provider.tools.map((t) => (
            <tr key={t.name}>
              <td>
                <a href={`#/hub-calls?tool=${encodeURIComponent(t.name)}`}>
                  <Mono>{t.name}</Mono>
                </a>
              </td>
              <td>
                <Badge tone={riskTone(t.risk)}>{t.risk}</Badge>
              </td>
              <td>
                <Text small>{t.description}</Text>
              </td>
            </tr>
          ))}
        </tbody>
      </Table>
    </Section>
  )
}
