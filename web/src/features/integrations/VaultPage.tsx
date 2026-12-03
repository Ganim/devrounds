import { useState } from 'react'
import { getProject } from '../../data/prefs.ts'
import { useSecrets } from '../../data/resources.ts'
import { Badge, Button, EmptyState, ListCard, Loading, Mono, Stack, Text, Time, Toolbar } from '../../ui/index.ts'
import { secretIdOf } from './integrations.ts'
import { SecretValueDialog } from './SecretValueDialog.tsx'
import './integrations.css'

// The tenant's vault (GET /api/secrets, `devrounds secret list`): names, scope, version, grants and last use. No value
// is ever listed or fetched; adding one is the only time the page holds a value, inside the dialog that typed it.
export function VaultPage({ selected }: { selected?: string }) {
  const secrets = useSecrets()
  const [adding, setAdding] = useState(false)
  const list = secrets.data ?? []
  return (
    <Stack>
      <Toolbar label="Vault actions">
        <Button variant="primary" size="sm" icon="plus" onClick={() => setAdding(true)}>
          Add secret
        </Button>
      </Toolbar>
      <Loading data={secrets.data} error={secrets.error}>
        {list.length === 0 ? (
          <EmptyState
            art="key"
            title="O cofre está vazio"
            text="Guarde aqui tokens e senhas que as integrações e os agentes usam. Ninguém vê o valor depois de salvo."
            action={{ label: 'Adicionar segredo', icon: 'plus', onClick: () => setAdding(true) }}
          />
        ) : (
          <Stack gap="sm" as="ul">
            {list.map((s) => {
              const id = secretIdOf(s)
              return (
                <li key={id}>
                  <ListCard
                    href={`#/vault/${encodeURIComponent(id)}`}
                    selected={id === selected}
                    status={
                      s.grants.length === 0
                        ? { tone: 'warn', label: 'no grant' }
                        : s.unused
                          ? { tone: 'idle', label: 'unused' }
                          : { tone: 'ok', label: 'granted' }
                    }
                    title={
                      <>
                        <Mono>{s.name}</Mono>
                        <Text as="span" muted>
                          {` ${s.project === null ? 'tenant-wide' : `project ${s.project}`} · ${s.environment}`}
                        </Text>
                      </>
                    }
                    meta={
                      <>
                        v{s.version} · {s.rotatedAt ? 'rotated' : 'set'} by {s.rotatedBy ?? s.createdBy}{' '}
                        <Time at={s.rotatedAt ?? s.createdAt} /> ·{' '}
                        {s.lastUsedAt ? (
                          <>
                            used <Time at={s.lastUsedAt} />
                          </>
                        ) : (
                          'never used'
                        )}
                      </>
                    }
                    trailing={
                      <span className="int-badges">
                        {s.unused ? <Badge tone="warn">unused 30 d</Badge> : null}
                        <Badge>
                          {s.grants.length} {s.grants.length === 1 ? 'grant' : 'grants'}
                        </Badge>
                      </span>
                    }
                  />
                </li>
              )
            })}
          </Stack>
        )}
      </Loading>
      <SecretValueDialog open={adding} target={null} project={getProject()} onClose={() => setAdding(false)} />
    </Stack>
  )
}
