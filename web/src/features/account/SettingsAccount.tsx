import { useEffect, useState } from 'react'
import type { AccountMemberJson } from '../../data/contract.ts'
import { signOut, useAccount, useAccountActions, useSignedIn } from '../../data/resources.ts'
import { useToast } from '../../ui/index.ts'
import { EmptyState } from '../../ui/v2/EmptyState.tsx'
import { ago, plural } from '../../ui/v2/format.ts'
import type { SettingsSectionProps } from '../../ui/v2/settings.tsx'
import { SettingsStack } from '../../ui/v2/settings-rows.tsx'
import { V2Icon } from '../../ui/v2/svg.tsx'

// Configurações › Conta e acesso (P5 IA spec §4, P5-T68): who is signed in, their tokens, and for a human the other
// members and the agents' tokens (control-plane auth/account.ts). A token's text shows once, right where it was made;
// revoking asks for a second click in place, because a revoked token cannot come back and an agent may be using it.

const KIND_PT: Record<string, string> = { human: 'Pessoa', agent: 'Agente' }
const failText = (err: unknown) =>
  err instanceof Error ? `${(err as { code?: string }).code ?? ''} ${err.message}`.trim() : String(err)

const lastUse = (at: string | null) => (at ? `usado há ${ago(at)}` : 'nunca usado')

export function AccountSection(_: SettingsSectionProps) {
  const account = useAccount()
  const signedIn = useSignedIn().data ?? null
  const me = account.data?.me
  const members = (account.data?.members ?? []).filter((m) => m.id !== me?.id)
  if (!account.data && !account.error) return null
  if (!me) {
    return (
      <EmptyState
        size="section"
        kind="error"
        title="Não deu para ler a sua conta"
        text="O servidor não respondeu. Tente de novo em instantes."
        action={{ label: 'Tentar de novo', onClick: () => location.reload() }}
      />
    )
  }
  const human = me.kind === 'human'
  return (
    <SettingsStack>
      <article className="slcard glass" aria-label="Você">
        <div className="sl-head">
          <div className="sl-id">
            <div className="sl-name">{signedIn?.user.name || me.name}</div>
            <div className="sl-sub">{signedIn?.user.email ?? 'Entrou com um token'}</div>
          </div>
          <span className="int-st">
            <span className="dot live" />
            {KIND_PT[me.kind] ?? me.kind}
          </span>
        </div>
        <dl className="sl-kv">
          <dt>Membro</dt>
          <dd className="mono">{me.name}</dd>
          <dt>Entra pela web</dt>
          <dd>{me.signsIn ? 'sim, com e-mail e senha' : 'não, só por token'}</dd>
        </dl>
        <div className="sl-foot">
          <button type="button" className="btn sm" onClick={() => void signOut().finally(() => location.reload())}>
            <V2Icon name="back" />
            Sair
          </button>
        </div>
      </article>

      <MemberTokens
        member={me}
        title="Seus tokens"
        sub="Um token deixa o terminal e os scripts agirem em seu nome, sem senha."
        canWrite={human}
      />

      {human ? (
        <article className="slcard glass" aria-label="Membros">
          <div className="sl-head">
            <div className="sl-id">
              <div className="sl-name">Membros</div>
              <div className="sl-sub">Quem mais age neste DevRounds. Agentes entram só por token.</div>
            </div>
            <span className="int-st">{plural(members.length, 'membro', 'membros')}</span>
          </div>
          {members.length === 0 ? (
            <EmptyState
              size="section"
              art="shield"
              title="Só você por aqui"
              text="Quando outra pessoa ou um agente entrar, eles aparecem aqui com os tokens de cada um."
            />
          ) : (
            <div className="cfs">
              {members.map((m) => (
                <MemberTokens key={m.id} member={m} title={m.name} sub={memberSub(m)} canWrite nested />
              ))}
            </div>
          )}
        </article>
      ) : null}
    </SettingsStack>
  )
}

const memberSub = (m: AccountMemberJson) =>
  `${KIND_PT[m.kind] ?? m.kind} · ${m.signsIn ? 'entra pela web' : 'só por token'} · ${plural(m.tokens.length, 'token', 'tokens')}`

function MemberTokens({
  member,
  title,
  sub,
  canWrite,
  nested,
}: {
  member: AccountMemberJson
  title: string
  sub: string
  canWrite: boolean
  nested?: boolean
}) {
  const actions = useAccountActions()
  const toast = useToast()
  const [made, setMade] = useState<{ id: string; token: string } | null>(null)
  const [confirming, setConfirming] = useState<string | null>(null)
  useEffect(() => {
    if (confirming === null) return
    const timer = setTimeout(() => setConfirming(null), 4000)
    return () => clearTimeout(timer)
  }, [confirming])
  // Another human's tokens are theirs to make; the server refuses it too (auth/account.ts).
  const canCreate = canWrite && (member.kind === 'agent' || !nested)

  const create = () =>
    actions.create({ member: member.id }).then(
      (issued) => {
        setMade(issued)
        toast({ text: 'Token criado. Copie agora: ele não aparece de novo.', tone: 'ok' })
      },
      (err) => toast({ text: `Não criou: ${failText(err)}`, tone: 'danger' }),
    )
  const revoke = (id: string) => {
    if (confirming !== id) {
      setConfirming(id)
      return
    }
    setConfirming(null)
    actions.revoke({ id }).then(
      () => {
        if (made?.id === id) setMade(null)
        toast({ text: 'Token revogado. Quem o usava perde o acesso agora.', tone: 'ok' })
      },
      (err) => toast({ text: `Não revogou: ${failText(err)}`, tone: 'danger' }),
    )
  }
  const copy = (token: string) =>
    navigator.clipboard.writeText(token).then(
      () => toast({ text: 'Token copiado.', tone: 'ok' }),
      () => toast({ text: 'Não deu para copiar; selecione o texto.', tone: 'warn' }),
    )

  const body = (
    <>
      {made ? (
        <div className="sl-note">
          <div className="cfr-secret">
            <code>{made.token}</code>
            <button type="button" className="btn ink sm" onClick={() => void copy(made.token)}>
              <V2Icon name="copy" />
              Copiar
            </button>
          </div>
          Guarde agora: o DevRounds guarda só a impressão dele e não mostra este texto de novo.
        </div>
      ) : null}
      {member.tokens.length === 0 && !made ? (
        nested ? (
          <div className="cfr-hint">Nenhum token ativo.</div>
        ) : (
          <EmptyState
            size="section"
            art="key"
            title="Nenhum token seu"
            text="Crie um quando quiser usar o DevRounds pelo terminal ou dar acesso a um script."
            action={
              canCreate ? { label: 'Criar token', onClick: () => void create(), disabled: actions.pending } : undefined
            }
          />
        )
      ) : (
        <div className="cfr">
          {member.tokens.map((t) => (
            <div className="cfr-item" key={t.id}>
              <div className="cfr-text">
                Token de {new Date(t.createdAt).toLocaleDateString('pt-BR')}
                <div className="cfr-hint">
                  criado há {ago(t.createdAt)} · {lastUse(t.lastUsedAt)}
                </div>
              </div>
              {canWrite ? (
                <button
                  type="button"
                  className={confirming === t.id ? 'btn danger sm' : 'btn sm'}
                  disabled={actions.pending}
                  onClick={() => revoke(t.id)}
                >
                  {confirming === t.id ? 'Confirmar revogação' : 'Revogar'}
                </button>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </>
  )

  if (nested) {
    return (
      <div className="cfr-member">
        <div className="sl-head">
          <div className="sl-id">
            <div className="cfr-label">{title}</div>
            <div className="cfr-hint">{sub}</div>
          </div>
          {canCreate ? (
            <button type="button" className="btn sm" disabled={actions.pending} onClick={() => void create()}>
              <V2Icon name="plus" />
              Novo token
            </button>
          ) : null}
        </div>
        {body}
      </div>
    )
  }
  return (
    <article className="slcard glass" aria-label={title}>
      <div className="sl-head">
        <div className="sl-id">
          <div className="sl-name">{title}</div>
          <div className="sl-sub">{sub}</div>
        </div>
        {canCreate && (member.tokens.length > 0 || made) ? (
          <button type="button" className="btn ink sm" disabled={actions.pending} onClick={() => void create()}>
            <V2Icon name="plus" />
            Novo token
          </button>
        ) : null}
      </div>
      {body}
    </article>
  )
}

export function AccountBadge() {
  return null
}
