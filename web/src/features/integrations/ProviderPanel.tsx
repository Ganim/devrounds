import { useState } from 'react'
import type { ProviderJson, SecretJson } from '../../data/contract.ts'
import type { ApiError } from '../../data/http.ts'
import { getProject } from '../../data/prefs.ts'
import { useProviderSettings, useProviders, useSecrets, useVaultAction } from '../../data/resources.ts'
import { useToast } from '../../ui/index.ts'
import { EmptyState } from '../../ui/v2/EmptyState.tsx'
import { ago, plural } from '../../ui/v2/format.ts'
import { settingsHref } from '../../ui/v2/settings.tsx'
import {
  configChanges,
  dotOf,
  engineLabel,
  failingNow,
  grantedTo,
  outcomeLabel,
  providerSecretOf,
  providerState,
  riskLabel,
  secretIdOf,
} from './integrations.ts'
import { type SecretTarget, SecretValueForm } from './SecretValueDialog.tsx'
import './v2-integrations.css'

// One hub provider, opened in place inside Configurações › Provedores do hub: on or off, what it still lacks, its
// settings (each saved when the field is left), the vault secrets it reads (set, rotated and released from here) and
// the tools the agents get from it. Every change is a human member's (DR453 otherwise).
export function ProviderPanel({ providerId }: { providerId: string }) {
  const providers = useProviders()
  const p = providers.data?.providers.find((candidate) => candidate.provider === providerId)
  if (!providers.data) return <div className="cxn-loading">Lendo o provedor…</div>
  if (!p)
    return (
      <EmptyState
        size="section"
        art="plug"
        title="Provedor não encontrado"
        text={`Esta instalação não tem o provedor ${providerId}.`}
        action={{ label: 'Ver provedores', href: settingsHref('provedores') }}
      />
    )
  return <Body key={p.provider} provider={p} />
}

function Body({ provider: p }: { provider: ProviderJson }) {
  const settings = useProviderSettings()
  const toast = useToast()
  const state = providerState(p)
  const toggle = () =>
    settings.save({ engine: p.engine, provider: p.provider, enabled: !p.enabled }).then(
      () => toast({ text: `${p.provider} ${p.enabled ? 'desligado' : 'ligado'}.`, tone: 'ok' }),
      (err: ApiError) => toast({ text: err.message, tone: 'danger' }),
    )
  return (
    <div className="cxn">
      <div className="cxn-head">
        <div className="cxn-main">
          <h2 className="cxn-title">{p.provider}</h2>
          <span className="cxn-meta">
            {engineLabel(p.engine)} · v{p.version} · roda {p.where === 'machine' ? 'na máquina' : 'no control plane'}
          </span>
        </div>
        <span className="int-st">
          <span className={`dot ${dotOf(state.tone)}`} />
          {state.label}
        </span>
        <button
          type="button"
          className={`sw${settings.pending ? ' busy' : ''}`}
          role="switch"
          aria-checked={p.enabled}
          aria-label={p.enabled ? `Desligar ${p.provider}` : `Ligar ${p.provider}`}
          title={p.enabled ? 'Ligado' : 'Desligado'}
          disabled={settings.pending}
          onClick={() => void toggle()}
        />
      </div>
      <Readiness provider={p} />
      <div className="cxn-kv glass">
        <div>
          <span>Chamadas em 24 h</span>
          <b>
            {p.calls24h}
            {p.errors24h > 0 ? ` · ${p.errors24h} sem sucesso` : ''}
          </b>
          <a
            className="cxn-link"
            href={settingsHref('chamadas', undefined, new URLSearchParams({ provider: p.provider }))}
          >
            Ver chamadas
          </a>
        </div>
        <div>
          <span>Última chamada</span>
          <b>
            {p.lastCall ? (
              <>
                <span className="cxn-mono">{p.lastCall.tool}</span> · {outcomeLabel(p.lastCall.outcome)}
                {p.lastCall.errorCode ? ` (${p.lastCall.errorCode})` : ''} · há {ago(p.lastCall.at)}
              </>
            ) : (
              'nenhuma ainda'
            )}
          </b>
        </div>
      </div>
      {p.configFields.length > 0 ? <Settings key={`${JSON.stringify(p.config)}`} provider={p} /> : null}
      <Secrets provider={p} />
      <Tools provider={p} />
    </div>
  )
}

function Readiness({ provider: p }: { provider: ProviderJson }) {
  if (!p.enabled)
    return (
      <div className="cxn-note">
        Desligado: os agentes não conseguem usar as ferramentas dele. Ligue no botão acima.
      </div>
    )
  if (p.missingSecrets.length > 0)
    return (
      <div className="cxn-note warn">
        Falta no cofre, ou sem liberação para {p.provider}: <b>{p.missingSecrets.join(', ')}</b>. Resolva em Segredos,
        logo abaixo.
      </div>
    )
  if (p.notReady !== null)
    return (
      <div className="cxn-note warn" title={p.notReady}>
        Incompleto: falta preencher um dos ajustes abaixo.
      </div>
    )
  if (failingNow(p) && p.lastCall)
    return (
      <div className="cxn-note bad">
        A última chamada falhou há {ago(p.lastCall.at)}
        {p.lastCall.errorCode ? ` (${p.lastCall.errorCode})` : ''}. Se a próxima der certo, o aviso some.
      </div>
    )
  return null
}

// The settings a workspace may give the provider: names and addresses, never a secret. A field left empty or equal to
// its default is not stored, so the default applies. Each field saves when the person leaves it, with a toast.
function Settings({ provider: p }: { provider: ProviderJson }) {
  const settings = useProviderSettings()
  const toast = useToast()
  const initial = () =>
    Object.fromEntries(
      p.configFields.map((field) => {
        const stored = p.config[field]
        return [field, stored === undefined || stored === p.defaults[field] ? '' : String(stored)]
      }),
    )
  const [values, setValues] = useState<Record<string, string>>(initial)
  const [saved, setSaved] = useState<Record<string, string>>(initial)
  const save = (field: string) => {
    if ((values[field] ?? '') === (saved[field] ?? '')) return
    void settings
      .save({ engine: p.engine, provider: p.provider, config: configChanges(p.configFields, p.defaults, values) })
      .then(
        () => {
          setSaved(values)
          toast({ text: `${field} salvo.`, tone: 'ok' })
        },
        (err: ApiError) => toast({ text: err.message, tone: 'danger' }),
      )
  }
  return (
    <section className="cxn-sec">
      <div className="cxn-k">Ajustes</div>
      <div className="cxn-kv glass">
        {p.configFields.map((field) => (
          <label key={field} className="cxn-field">
            <span>{field}</span>
            <input
              className="dlg-input"
              spellCheck={false}
              placeholder={p.defaults[field] === undefined ? '' : `padrão: ${String(p.defaults[field])}`}
              value={values[field] ?? ''}
              onChange={(event) => setValues({ ...values, [field]: event.target.value })}
              onBlur={() => save(field)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') save(field)
              }}
            />
          </label>
        ))}
      </div>
    </section>
  )
}

// The vault secrets the manifest names, as a call from this project would resolve them: the project's own, else the
// workspace's. The value is never read back; a row shows whether it is set, its version and whether it is released.
function Secrets({ provider: p }: { provider: ProviderJson }) {
  const secrets = useSecrets()
  const vault = useVaultAction()
  const toast = useToast()
  const [target, setTarget] = useState<SecretTarget>(null)
  const project = getProject()
  if (p.secrets.length === 0) return null
  const grant = (secret: SecretJson) =>
    vault
      .run({
        verb: 'grant',
        name: secret.name,
        scope: { project: secret.project, environment: secret.environment },
        subject: { provider: p.provider },
      })
      .then(
        () => toast({ text: `${p.provider} agora pode ler ${secret.name}.`, tone: 'ok' }),
        (err: ApiError) => toast({ text: err.message, tone: 'danger' }),
      )
  return (
    <section className="cxn-sec">
      <div className="cxn-k">Segredos que ele usa</div>
      <ul className="cxn-kv glass">
        {p.secrets.map((name) => {
          const secret = providerSecretOf(secrets.data ?? [], name, project)
          const granted = secret !== null && grantedTo(secret, p.provider)
          return (
            <li key={name}>
              <span className="cxn-mono cxn-grow">
                {secret ? <a href={settingsHref('segredos', secretIdOf(secret))}>{name}</a> : name}
              </span>
              <span className="int-st">
                <span className={`dot ${secret === null ? 'warn' : granted ? 'live' : 'warn'}`} />
                {secret === null ? 'Não guardado' : granted ? `Liberado · v${secret.version}` : 'Sem liberação'}
              </span>
              {secret && !granted ? (
                <button
                  type="button"
                  className="btn ink sm"
                  disabled={vault.pending}
                  onClick={() => void grant(secret)}
                >
                  Liberar
                </button>
              ) : null}
              <button
                type="button"
                className={secret ? 'btn sm' : 'btn ink sm'}
                onClick={() =>
                  setTarget({
                    name,
                    scope: { project: secret?.project ?? null, environment: 'default' },
                    exists: secret !== null,
                  })
                }
              >
                {secret ? 'Trocar valor' : 'Guardar valor'}
              </button>
            </li>
          )
        })}
      </ul>
      {target ? (
        <SecretValueForm key={target.name} target={target} project={project} onDone={() => setTarget(null)} />
      ) : null}
    </section>
  )
}

function Tools({ provider: p }: { provider: ProviderJson }) {
  if (p.tools.length === 0) return null
  return (
    <section className="cxn-sec">
      <div className="cxn-k">{plural(p.tools.length, 'ferramenta', 'ferramentas')} para os agentes</div>
      <ul className="cxn-kv glass">
        {p.tools.map((t) => (
          <li key={t.name} className="cxn-tool">
            <a
              className="cxn-mono"
              href={settingsHref('chamadas', undefined, new URLSearchParams({ tool: t.name }))}
              title={t.description}
            >
              {t.name}
            </a>
            <span className={`v2pill cxn-risk ${t.risk ?? ''}`}>{riskLabel(t.risk)}</span>
          </li>
        ))}
      </ul>
    </section>
  )
}
