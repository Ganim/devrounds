import { useState } from 'react'
import type { ArtifactJson, PullChangesJson, RepoChangeJson } from '../../data/contract.ts'
import { usePatchText, useTaskChanges } from '../../data/resources.ts'
import { type PatchFile, parsePatch } from '../../lib/patch.ts'
import { DiffView } from '../../ui/index.ts'
import { V2Icon } from '../../ui/v2/svg.tsx'

// Mudanças (P7-T04, P7 design §2.D 21): what a task changed, side by side in Monaco: the patch each run captured
// (P7-T06 artifacts) and the files of its pull requests as the code host has them now. Closed until asked for: opening
// it reads the host, which a task dialog opened only to check a criterion should not cost.

const PR_STATE: Record<string, string> = { open: 'aberta', merged: 'mergeada', closed: 'fechada', draft: 'rascunho' }
const STATUS: Record<RepoChangeJson['status'], string> = {
  added: 'A',
  modified: 'M',
  removed: 'D',
  renamed: 'R',
  copied: 'C',
  changed: 'M',
  unchanged: '=',
}

export function TaskChanges({ taskKey }: { taskKey: string }) {
  const [open, setOpen] = useState(false)
  return (
    <section className="pl-sec" aria-label="Mudanças">
      <h4>
        <button
          type="button"
          className="pl-disclose"
          aria-expanded={open}
          title={open ? 'Fechar as mudanças' : 'Ver o que esta tarefa mudou no código'}
          onClick={() => setOpen(!open)}
        >
          <V2Icon name="chevron" />
          Mudanças
        </button>
      </h4>
      {open ? <ChangesBody taskKey={taskKey} /> : null}
    </section>
  )
}

function ChangesBody({ taskKey }: { taskKey: string }) {
  const changes = useTaskChanges(taskKey)
  if (changes.error) return <div className="pl-none">Não consegui ler as mudanças: {changes.error.message}</div>
  if (!changes.data) return <div className="pl-none">Lendo as mudanças…</div>
  const { patches, pulls } = changes.data
  if (patches.length === 0 && pulls.length === 0)
    return <div className="pl-none">Nenhuma execução guardou um patch e nenhuma PR está ligada a esta tarefa.</div>
  return (
    <div className="pl-changes">
      {pulls.map((pull) => (
        <PullBlock key={`${pull.repo}#${pull.number}`} pull={pull} />
      ))}
      {patches.map((patch) => (
        <PatchBlock key={patch.id} artifact={patch} />
      ))}
    </div>
  )
}

function PullBlock({ pull }: { pull: PullChangesJson }) {
  const [shown, setShown] = useState<string | null>(null)
  const change = pull.changes.find((c) => c.path === shown) ?? null
  const file = change?.patch ? (parsePatch(change.patch, change.path)[0] ?? null) : null
  return (
    <div className="pl-change">
      <div className="pl-change-head">
        {pull.url ? (
          <a href={pull.url} target="_blank" rel="noreferrer" title="Abrir a PR no GitHub">
            #{pull.number}
          </a>
        ) : (
          <span>#{pull.number}</span>
        )}{' '}
        <span className="pl-change-title">{pull.title ?? pull.repo}</span>
        <span className="chip">{PR_STATE[pull.state] ?? pull.state}</span>
      </div>
      {pull.error ? <div className="pl-none">Arquivos indisponíveis: {pull.error}</div> : null}
      <Files
        files={pull.changes.map((c) => ({
          path: c.path,
          mark: STATUS[c.status],
          sub: `+${c.additions} −${c.deletions}`,
        }))}
        shown={shown}
        onShow={setShown}
      />
      {pull.truncated ? <div className="pl-none">Mostrando os primeiros {pull.changes.length} arquivos.</div> : null}
      {change ? (
        file ? (
          <Diff file={file} repo={pull.repo} />
        ) : (
          <div className="pl-none">
            Sem diff para mostrar (binário ou grande demais).{' '}
            {pull.url ? (
              <a href={`${pull.url}/files`} target="_blank" rel="noreferrer">
                Ver no GitHub
              </a>
            ) : null}
          </div>
        )
      ) : null}
    </div>
  )
}

function PatchBlock({ artifact }: { artifact: ArtifactJson }) {
  const [open, setOpen] = useState(false)
  const [shown, setShown] = useState<string | null>(null)
  const text = usePatchText(artifact, open)
  const files = text.data ? parsePatch(text.data) : []
  const file = files.find((f) => f.path === shown) ?? null
  return (
    <div className="pl-change">
      <div className="pl-change-head">
        <button
          type="button"
          className="pl-disclose"
          aria-expanded={open}
          title="Ler o patch que a execução guardou"
          onClick={() => setOpen(!open)}
        >
          <V2Icon name="chevron" />
          Patch
        </button>{' '}
        <span className="pl-change-title mono">{artifact.name}</span>
        <a className="dim" href={`#/runs/${artifact.run}`} title="Abrir a execução que guardou o patch">
          {artifact.jobType}
        </a>
      </div>
      {open && text.error ? <div className="pl-none">Não consegui ler o patch: {text.error.message}</div> : null}
      {open && !text.data && !text.error ? <div className="pl-none">Lendo o patch…</div> : null}
      {open && text.data ? (
        <>
          <Files
            files={files.map((f) => ({ path: f.path, mark: f.binary ? 'B' : 'M', sub: '' }))}
            shown={shown}
            onShow={setShown}
          />
          {file ? (
            file.binary ? (
              <div className="pl-none">Arquivo binário: sem diff de texto.</div>
            ) : (
              <Diff file={file} repo={null} />
            )
          ) : null}
        </>
      ) : null}
    </div>
  )
}

function Files(props: {
  files: { path: string; mark: string; sub: string }[]
  shown: string | null
  onShow: (path: string | null) => void
}) {
  return (
    <ul className="pl-files">
      {props.files.map((f) => (
        <li key={f.path}>
          <button
            type="button"
            className={`pl-file${props.shown === f.path ? ' on' : ''}`}
            aria-pressed={props.shown === f.path}
            title={props.shown === f.path ? 'Fechar o diff' : `Ver o diff de ${f.path}`}
            onClick={() => props.onShow(props.shown === f.path ? null : f.path)}
          >
            <span className="pl-file-mark">{f.mark}</span>
            <span className="pl-file-path">{f.path}</span>
            {f.sub ? <span className="dim">{f.sub}</span> : null}
          </button>
        </li>
      ))}
    </ul>
  )
}

function Diff({ file, repo }: { file: PatchFile; repo: string | null }) {
  const query = new URLSearchParams({ path: file.path })
  if (repo) query.set('repo', repo)
  return (
    <div className="pl-diff">
      <div className="pl-diff-head">
        <span className="mono">
          {file.previousPath ? `${file.previousPath} → ` : ''}
          {file.path}
        </span>
        <a className="btn sm" href={`#codigo?${query}`} title="Abrir o arquivo inteiro no Código">
          <V2Icon name="file" />
          Abrir no Código
        </a>
      </div>
      <DiffView path={file.path} original={file.original} modified={file.modified} label={`Mudanças em ${file.path}`} />
    </div>
  )
}
