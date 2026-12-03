import { useState } from 'react'
import type { SecretJson } from '../../data/contract.ts'
import { getProject } from '../../data/prefs.ts'
import { useSecrets } from '../../data/resources.ts'
import { Icon } from '../../ui/icons.tsx'
import { EmptyState } from '../../ui/v2/EmptyState.tsx'
import { ago, plural } from '../../ui/v2/format.ts'
import { settingsHref } from '../../ui/v2/settings.tsx'
import { V2Icon } from '../../ui/v2/svg.tsx'
import { scopeLabel, secretIdOf } from './integrations.ts'
import { SecretValueForm } from './SecretValueDialog.tsx'
import './v2-integrations.css'

// Configurações › Segredos (P5 IA spec §4): the workspace's vault as cards, name, where it applies, who may read it and
// when it was last read. No value is ever listed or fetched. "Novo segredo" opens its form in place, above the cards;
// a card opens the secret in place (`#configuracoes/segredos/<id>`).

/** A secret's state in one word: nobody may read it, nothing read it in 30 days, or in use. */
export function secretState(s: SecretJson): { dot: string; label: string } {
  if (s.grants.length === 0) return { dot: 'warn', label: 'Sem liberação' }
  if (s.unused) return { dot: '', label: 'Sem uso há 30 d' }
  return { dot: 'live', label: 'Em uso' }
}

// `selected` is what the old `#/vault` route passed; the list opens a secret in place instead.
export function VaultPage(_: { selected?: string } = {}) {
  const secrets = useSecrets()
  const [adding, setAdding] = useState(false)
  const list = secrets.data ?? []
  const add = (
    <button type="button" className="btn ink sm" onClick={() => setAdding(true)} disabled={adding}>
      <V2Icon name="plus" />
      Novo segredo
    </button>
  )
  return (
    <div className="cxn">
      {list.length > 0 || adding ? (
        <div className="cxn-bar">
          <span className="cxn-count">{plural(list.length, 'segredo', 'segredos')}</span>
          {add}
        </div>
      ) : null}
      {adding ? <SecretValueForm target={null} project={getProject()} onDone={() => setAdding(false)} /> : null}
      {secrets.error ? (
        <EmptyState
          size="section"
          kind="error"
          title="Não deu para ler o cofre"
          text="O servidor não respondeu. Tente de novo em instantes."
          action={{ label: 'Tentar de novo', icon: 'rotate-cw', onClick: () => location.reload() }}
        />
      ) : !secrets.data ? (
        <div className="cxn-loading">Lendo o cofre…</div>
      ) : list.length === 0 && !adding ? (
        <EmptyState
          size="section"
          art="key"
          title="O cofre está vazio"
          text="Guarde aqui os tokens e senhas que as integrações e os agentes usam. Depois de salvo, ninguém vê o valor."
          action={{ label: 'Novo segredo', icon: 'plus', onClick: () => setAdding(true) }}
        />
      ) : (
        <ul className="cxn-list">
          {list.map((s) => {
            const state = secretState(s)
            const changed = s.rotatedAt ?? s.createdAt
            return (
              <li key={secretIdOf(s)}>
                <a className="cxn-row glass" href={settingsHref('segredos', secretIdOf(s))}>
                  <span className="cxn-ico">
                    <Icon name="key-round" />
                  </span>
                  <span className="cxn-main">
                    <span className="cxn-name">{s.name}</span>
                    <span className="cxn-meta">
                      {scopeLabel(s)} · v{s.version} · {s.rotatedAt ? 'trocado' : 'guardado'} há {ago(changed)} ·{' '}
                      {s.lastUsedAt ? `lido há ${ago(s.lastUsedAt)}` : 'nunca lido'}
                    </span>
                  </span>
                  <span className="cxn-side">
                    <span className="cxn-pill">{plural(s.grants.length, 'liberação', 'liberações')}</span>
                    <span className="int-st">
                      <span className={`dot ${state.dot}`} />
                      {state.label}
                    </span>
                    <V2Icon name="chevron" />
                  </span>
                </a>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
