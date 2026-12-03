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
import { useToast } from '../../ui/index.ts'
import { EmptyState } from '../../ui/v2/EmptyState.tsx'
import { ago, plural } from '../../ui/v2/format.ts'
import { settingsHref } from '../../ui/v2/settings.tsx'
import { V2Icon } from '../../ui/v2/svg.tsx'
import { parseSecretId, scopeLabel } from './integrations.ts'
import { SecretValueForm } from './SecretValueDialog.tsx'
import { secretState } from './VaultPage.tsx'
import './v2-integrations.css'

// One secret, opened in place inside Configurações › Segredos: what it is, who may read it and every read of it.
// "Trocar valor" stores a new version typed in place (the value is never shown); "Apagar" overwrites the ciphertext and
// keeps grants and reads as history. A destructive click asks once more on the same button, never in a second modal.

const GRANT_KIND: Record<string, string> = { provider: 'Integração', job_type: 'Tipo de job', member: 'Pessoa' }

export function SecretPanel({ secretId }: { secretId: string }) {
  const secrets = useSecrets()
  const wanted = parseSecretId(secretId)
  const s = wanted
    ? secrets.data?.find(
        (c) => c.name === wanted.name && c.environment === wanted.environment && c.project === wanted.project,
      )
    : undefined
  if (!secrets.data) return <div className="cxn-loading">Lendo o segredo…</div>
  if (!s)
    return (
      <EmptyState
        size="section"
        art="key"
        title="Segredo não encontrado"
        text="Ele foi apagado ou pertence a outro projeto."
        action={{ label: 'Ver segredos', href: settingsHref('segredos') }}
      />
    )
  return <Body key={secretId} secret={s} />
}

/** A button that asks once more on itself before a destructive action, then runs it. */
export function ConfirmButton({
  label,
  confirm,
  disabled,
  onConfirm,
  className = 'btn sm',
}: {
  label: string
  confirm: string
  disabled?: boolean
  onConfirm: () => void
  className?: string
}) {
  const [asking, setAsking] = useState(false)
  return (
    <button
      type="button"
      className={`${className}${asking ? ' cxn-danger' : ''}`}
      disabled={disabled}
      onBlur={() => setAsking(false)}
      onClick={() => {
        if (!asking) return setAsking(true)
        setAsking(false)
        onConfirm()
      }}
    >
      {asking ? confirm : label}
    </button>
  )
}

function Body({ secret: s }: { secret: SecretJson }) {
  const scope: SecretScope = { project: s.project, environment: s.environment }
  const [rotating, setRotating] = useState(false)
  const vault = useVaultAction()
  const toast = useToast()
  const state = secretState(s)
  const remove = () =>
    vault.run({ verb: 'remove', name: s.name, scope }).then(
      () => {
        toast({ text: `${s.name} apagado do cofre.`, tone: 'ok' })
        location.hash = settingsHref('segredos')
      },
      (err: ApiError) => toast({ text: err.message, tone: 'danger' }),
    )
  return (
    <div className="cxn">
      <div className="cxn-head">
        <div className="cxn-main">
          <h2 className="cxn-title">{s.name}</h2>
          <span className="cxn-meta">{scopeLabel(s)}</span>
        </div>
        <span className="int-st">
          <span className={`dot ${state.dot}`} />
          {state.label}
        </span>
      </div>
      <div className="cxn-actions start">
        <button type="button" className="btn ink sm" disabled={rotating} onClick={() => setRotating(true)}>
          <V2Icon name="refresh" />
          Trocar valor
        </button>
        <ConfirmButton label="Apagar" confirm="Apagar de vez?" disabled={vault.pending} onConfirm={remove} />
      </div>
      {rotating ? (
        <SecretValueForm
          target={{ name: s.name, scope, exists: true }}
          project={getProject()}
          onDone={() => setRotating(false)}
        />
      ) : null}
      <div className="cxn-kv glass">
        <div>
          <span>Versão</span>
          <b>{s.version}</b>
        </div>
        <div>
          <span>Guardado</span>
          <b>
            por {s.createdBy} há {ago(s.createdAt)}
          </b>
        </div>
        {s.rotatedAt ? (
          <div>
            <span>Trocado</span>
            <b>
              por {s.rotatedBy} há {ago(s.rotatedAt)}
            </b>
          </div>
        ) : null}
        {s.expiresAt ? (
          <div>
            <span>Expira</span>
            <b>
              em {new Date(s.expiresAt).toLocaleDateString('pt-BR')}
              {s.managedBy ? ` · renovado por ${s.managedBy}` : ''}
            </b>
          </div>
        ) : null}
        <div>
          <span>Última leitura</span>
          <b>{s.lastUsedAt ? `há ${ago(s.lastUsedAt)}` : 'nunca'}</b>
        </div>
        <div>
          <span>Valor</span>
          <b className="cxn-dim">só escrita, nunca aparece</b>
        </div>
      </div>
      <Grants secret={s} scope={scope} />
      <Uses secret={s} scope={scope} />
    </div>
  )
}

function Grants({ secret, scope }: { secret: SecretJson; scope: SecretScope }) {
  const vault = useVaultAction()
  const providers = useProviders()
  const toast = useToast()
  const [other, setOther] = useState<'job_type' | 'member' | null>(null)
  const [subject, setSubject] = useState('')
  const project = secret.project ?? getProject()
  const subjectOf = (kind: string, value: string): GrantSubject =>
    kind === 'provider'
      ? { provider: value }
      : kind === 'job_type'
        ? { jobType: { project, key: value } }
        : { member: value }
  const act = (verb: 'grant' | 'revoke', kind: string, value: string) =>
    vault.run({ verb, name: secret.name, scope, subject: subjectOf(kind, value) }).then(
      () => {
        toast({
          text: verb === 'grant' ? `${value} agora pode ler ${secret.name}.` : `${value} não lê mais ${secret.name}.`,
          tone: 'ok',
        })
        if (verb === 'grant') {
          setSubject('')
          setOther(null)
        }
      },
      (err: ApiError) => toast({ text: err.message, tone: 'danger' }),
    )
  const granted = new Set(secret.grants.filter((g) => g.kind === 'provider').map((g) => g.subject))
  // A provider that declares this secret's name comes first: it is the one that will ask for it.
  const offered = (providers.data?.providers ?? [])
    .filter((p) => !granted.has(p.provider))
    .sort((a, b) => Number(b.secrets.includes(secret.name)) - Number(a.secrets.includes(secret.name)))
  return (
    <section className="cxn-sec">
      <div className="cxn-k">Quem pode ler</div>
      {secret.grants.length === 0 ? (
        <div className="cxn-note warn">
          Ninguém pode ler este segredo ainda. Libere para a integração que vai usá-lo.
        </div>
      ) : (
        <ul className="cxn-kv glass">
          {secret.grants.map((g) => (
            <li key={`${g.kind}:${g.subject}`}>
              <span>{GRANT_KIND[g.kind] ?? g.kind}</span>
              <b className="cxn-mono">{g.subject}</b>
              <span className="cxn-dim cxn-grow">
                por {g.createdBy} há {ago(g.createdAt)}
              </span>
              <ConfirmButton
                label="Revogar"
                confirm="Revogar?"
                className="btn sm"
                disabled={vault.pending}
                onConfirm={() => void act('revoke', g.kind, g.subject)}
              />
            </li>
          ))}
        </ul>
      )}
      <div className="cxn-k">Liberar para</div>
      <div className="cxn-chips">
        {offered.map((p) => (
          <button
            key={p.provider}
            type="button"
            className={`v2pill cxn-chip${p.secrets.includes(secret.name) ? ' on' : ''}`}
            disabled={vault.pending}
            onClick={() => void act('grant', 'provider', p.provider)}
          >
            <V2Icon name="plus" />
            {p.provider}
          </button>
        ))}
        <button type="button" className="v2pill cxn-chip" onClick={() => setOther('job_type')}>
          <V2Icon name="plus" />
          Tipo de job
        </button>
        <button type="button" className="v2pill cxn-chip" onClick={() => setOther('member')}>
          <V2Icon name="plus" />
          Pessoa
        </button>
      </div>
      {other ? (
        <form
          className="cxn-inline"
          onSubmit={(event) => {
            event.preventDefault()
            if (subject.trim() !== '') void act('grant', other, subject.trim())
          }}
        >
          <input
            className="dlg-input"
            spellCheck={false}
            aria-label={other === 'job_type' ? `Tipo de job de ${project}` : 'Nome da pessoa'}
            placeholder={other === 'job_type' ? `Tipo de job de ${project}, ex.: work` : 'Nome da pessoa'}
            value={subject}
            onChange={(event) => setSubject(event.target.value)}
          />
          <button type="submit" className="btn ink sm" disabled={vault.pending || subject.trim() === ''}>
            Liberar
          </button>
          <button type="button" className="btn sm" onClick={() => setOther(null)}>
            Cancelar
          </button>
        </form>
      ) : null}
    </section>
  )
}

function Uses({ secret, scope }: { secret: SecretJson; scope: SecretScope }) {
  const uses = useSecretUses(secret.name, scope)
  const rows = uses.data ?? []
  return (
    <section className="cxn-sec">
      <div className="cxn-k">Leituras {rows.length > 0 ? `· ${plural(rows.length, 'última', 'últimas')}` : ''}</div>
      {uses.error ? (
        <div className="cxn-note warn">Não deu para ler as leituras agora. Reabra o segredo em instantes.</div>
      ) : !uses.data ? (
        <div className="cxn-loading">Lendo…</div>
      ) : rows.length === 0 ? (
        <div className="cxn-note">Ninguém leu este segredo ainda.</div>
      ) : (
        <ul className="cxn-kv glass">
          {rows.map((u) => (
            // A read has no id of its own; one reader reads a version once per run start or tool call.
            <li key={`${u.at}:${u.version}:${u.run ?? u.member}:${u.tool}`}>
              <span>há {ago(u.at)}</span>
              <b className="cxn-grow">
                {u.run ? <a href={`#/runs/${u.run}`}>execução {shortId(u.run)}</a> : u.member ? u.member : ''}
                {u.task ? <span className="cxn-dim"> · {u.task}</span> : null}
              </b>
              <span className="cxn-mono cxn-dim">
                {u.provider ? `${u.provider}${u.tool ? ` ${u.tool}` : ''}` : 'ambiente da execução'} · v{u.version}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
