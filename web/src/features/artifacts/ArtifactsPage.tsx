import type { ArtifactJson } from '../../data/contract.ts'
import { galleryItem, useArtifacts } from '../../data/resources.ts'
import { shortId } from '../../lib/format.ts'
import {
  ArtifactGallery,
  EmptyState,
  Field,
  Input,
  Loading,
  Mono,
  Section,
  Select,
  Stack,
  Time,
  Toolbar,
} from '../../ui/index.ts'

const KINDS = ['', 'screenshot', 'video', 'trace', 'har', 'diff', 'baseline', 'file'].map((value) => ({
  value,
  label: value || 'any',
}))

// What runs uploaded through the hub tool artifact_put (GET /artifacts, `devrounds artifact list`), one strip per run,
// newest run first. Filters live in the hash (#/artifacts?kind=screenshot&task=P4-T07), so a filtered gallery is a link.
export function ArtifactsPage({ filters }: { filters: URLSearchParams }) {
  const query = new URLSearchParams()
  for (const name of ['run', 'task', 'kind']) {
    const value = filters.get(name)
    if (value) query.set(name, value)
  }
  const artifacts = useArtifacts(query)
  const filter = (name: string, value: string) => {
    const next = new URLSearchParams(filters)
    if (value) next.set(name, value)
    else next.delete(name)
    location.hash = `#/artifacts${next.size > 0 ? `?${next}` : ''}`
  }
  const text = (name: string, label: string) => (
    <Field label={label}>
      {({ id }) => (
        <Input
          id={id}
          key={filters.get(name) ?? ''}
          defaultValue={filters.get(name) ?? ''}
          placeholder="any"
          spellCheck={false}
          onKeyDown={(e) => e.key === 'Enter' && filter(name, e.currentTarget.value.trim())}
          onBlur={(e) => filter(name, e.currentTarget.value.trim())}
        />
      )}
    </Field>
  )
  const runs = byRun(artifacts.data?.artifacts ?? [])
  return (
    <Stack>
      <Toolbar label="Artifact filters">
        {text('task', 'Task')}
        {text('run', 'Run id')}
        <Field label="Kind">
          {({ id }) => (
            <Select
              id={id}
              options={KINDS}
              value={filters.get('kind') ?? ''}
              onChange={(e) => filter('kind', e.target.value)}
            />
          )}
        </Field>
      </Toolbar>
      <Loading data={artifacts.data} error={artifacts.error}>
        {runs.length === 0 ? (
          filters.size > 0 ? (
            <EmptyState
              kind="filtered"
              title="Nenhum artefato com esses filtros"
              text="Tente outro tipo, outra execução ou outra tarefa."
              action={{ label: 'Limpar filtros', icon: 'x', href: '#/artifacts' }}
            />
          ) : (
            <EmptyState
              art="document"
              title="Nenhum artefato ainda"
              text="Prints, gravações e rastros que as execuções guardam aparecem aqui, agrupados por execução."
              action={{ label: 'Ver execuções', icon: 'activity', href: '#/runs' }}
            />
          )
        ) : (
          runs.map(([run, items]) => {
            const first = items[0] as ArtifactJson
            return (
              <Section
                key={run}
                level={3}
                title={
                  <a href={`#/runs/${run}`}>
                    run <Mono>{shortId(run)}</Mono> · {first.jobType}
                  </a>
                }
                meta={
                  <>
                    {first.task ? (
                      <>
                        <a href={`#/board/${encodeURIComponent(first.task)}`}>
                          <Mono>{first.task}</Mono>
                        </a>
                        {' · '}
                      </>
                    ) : null}
                    {items.length} {items.length === 1 ? 'artifact' : 'artifacts'} · last <Time at={first.createdAt} />
                  </>
                }
              >
                <ArtifactGallery label={`Artifacts of run ${shortId(run)}`} items={items.map(galleryItem)} />
              </Section>
            )
          })
        )}
      </Loading>
    </Stack>
  )
}

/** Artifacts grouped by run, keeping the newest-first order of both the runs and their artifacts. */
function byRun(artifacts: ArtifactJson[]): [string, ArtifactJson[]][] {
  const runs = new Map<string, ArtifactJson[]>()
  for (const a of artifacts) runs.set(a.run, [...(runs.get(a.run) ?? []), a])
  return [...runs]
}
