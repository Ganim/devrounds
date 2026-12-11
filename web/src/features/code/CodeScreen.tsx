import { useState } from 'react'
import type { CodeEntryJson, CodeFileJson } from '../../data/contract.ts'
import { getProject } from '../../data/prefs.ts'
import { useCodeFile, useCodeRepos, useCodeTree, useMemberPref, useProjects } from '../../data/resources.ts'
import { formatBytes } from '../../lib/format.ts'
import { CodeEditor, EmptyState, useToast } from '../../ui/index.ts'
import { V2Icon } from '../../ui/v2/svg.tsx'
import './code.css'

// Código (P7-T04, P7 design §2.D 20): the project's repository as its code host has it, one directory at a time, and a
// file in the Monaco viewer. The repository, ref, directory, file and line live in the hash
// (`#codigo?repo=&ref=&dir=&path=&line=`), so a file is a link. Nothing is kept: each read goes through the control
// plane to the host and comes back no-store. "Abrir no editor" opens the file in the member's own editor through the
// `editor.deeplink` preference.

/** The member's editor deeplink (pref `editor.deeplink`): which editor, and where the repository is checked out. */
export type EditorDeeplink = { editor: 'vscode' | 'cursor' | 'none'; root: string }
const DEEPLINK_PREF = 'editor.deeplink'
const NO_DEEPLINK: EditorDeeplink = { editor: 'none', root: '' }
const EDITORS = [
  { id: 'vscode', label: 'VS Code' },
  { id: 'cursor', label: 'Cursor' },
] as const

/** The editor URL of a file: `vscode://file/<root>/<path>:<line>` (the same scheme in Cursor). */
export function deeplinkOf(pref: EditorDeeplink, path: string, line?: number): string | null {
  if (pref.editor === 'none' || pref.root.trim() === '') return null
  const root = pref.root.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  const at = `${root.startsWith('/') ? '' : '/'}${root}/${path}${line ? `:${line}` : ''}`
  return `${pref.editor}://file${encodeURI(at)}`
}

const go = (next: URLSearchParams) => {
  location.hash = `#codigo${next.size > 0 ? `?${next}` : ''}`
}

export function CodeScreen({ query }: { query: URLSearchParams }) {
  const repos = useCodeRepos()
  const list = repos.data?.repos ?? []
  const repo = query.get('repo') ?? (list.length === 1 ? (list[0]?.repo ?? null) : null)
  if (repos.error)
    return (
      <EmptyState
        kind="error"
        title="Não consegui ler os repositórios"
        text={repos.error.message}
        action={{ label: 'Tentar de novo', icon: 'rotate-cw', onClick: repos.refresh }}
      />
    )
  if (!repos.data)
    return (
      <div className="cd-loading" aria-busy="true">
        Lendo os repositórios…
      </div>
    )
  if (list.length === 0)
    return (
      <EmptyState
        art="document"
        title="Nenhum repositório ligado a este projeto"
        text="Ligue um com devrounds repo link --provider github --repo dono/nome; o código aparece aqui, lido do GitHub a cada vez."
      />
    )
  return (
    <div className="cd">
      {list.length > 1 ? (
        <nav className="seg cd-repos" aria-label="Repositório">
          {list.map((r) => (
            <button
              key={r.repo}
              type="button"
              className={r.repo === repo ? 'on' : ''}
              aria-pressed={r.repo === repo}
              title={`Ver ${r.repo}`}
              onClick={() => go(new URLSearchParams({ repo: r.repo }))}
            >
              {r.repo}
            </button>
          ))}
        </nav>
      ) : null}
      {repo ? <Browser repo={repo} query={query} /> : <div className="cd-none">Escolha um repositório acima.</div>}
    </div>
  )
}

function Browser({ repo, query }: { repo: string; query: URLSearchParams }) {
  const path = query.get('path')
  const dir = query.get('dir') ?? (path ? path.split('/').slice(0, -1).join('/') : '')
  const tree = useCodeTree(repo, query.get('ref'), dir)
  // The ref the tree answered (the default branch when the hash names none) pins the file to the same commit line.
  const ref = query.get('ref') ?? tree.data?.ref ?? null
  const file = useCodeFile(repo, ref, path && (query.get('ref') || tree.data) ? path : null)
  const line = Number(query.get('line')) || undefined
  const move = (change: Record<string, string | null>) => {
    const next = new URLSearchParams(query)
    next.set('repo', repo)
    for (const [k, v] of Object.entries(change)) {
      if (v === null || v === '') next.delete(k)
      else next.set(k, v)
    }
    go(next)
  }
  return (
    <div className="cd-body">
      <section className="cd-tree glass" aria-label="Arquivos">
        <header className="cd-head">
          <span className="chip mono" title="Branch, tag ou commit lido">
            {ref ?? '…'}
          </span>
          <Crumbs repo={repo} dir={dir} onGo={(to) => move({ dir: to, path: null, line: null })} />
        </header>
        {tree.error ? (
          <div className="cd-err" role="alert">
            {tree.error.message}
          </div>
        ) : !tree.data ? (
          <div className="cd-loading" aria-busy="true">
            Lendo…
          </div>
        ) : (
          <ul className="cd-entries">
            {dir ? (
              <li>
                <button
                  type="button"
                  className="cd-entry"
                  title="Pasta acima"
                  onClick={() => move({ dir: dir.split('/').slice(0, -1).join('/'), path: null, line: null })}
                >
                  <V2Icon name="back" />
                  ..
                </button>
              </li>
            ) : null}
            {tree.data.entries.map((e) => (
              <li key={e.path}>
                <Entry
                  entry={e}
                  open={e.path === path}
                  onOpen={() =>
                    e.type === 'dir'
                      ? move({ dir: e.path, path: null, line: null })
                      : move({ path: e.path, line: null })
                  }
                />
              </li>
            ))}
            {tree.data.entries.length === 0 ? <li className="cd-none">Pasta vazia.</li> : null}
          </ul>
        )}
      </section>
      <section className="cd-file glass" aria-label="Arquivo">
        {path ? (
          <FileView
            path={path}
            line={line}
            file={file.data}
            error={file.error?.message ?? null}
            loading={file.loading}
            onReload={file.refresh}
          />
        ) : (
          <div className="cd-pick">
            <V2Icon name="file" />
            <span>Escolha um arquivo à esquerda.</span>
            {tree.data ? (
              <a className="btn sm" href={tree.data.webUrl} target="_blank" rel="noreferrer" title="Abrir no GitHub">
                <V2Icon name="ext" />
                Abrir no repositório
              </a>
            ) : null}
          </div>
        )}
      </section>
    </div>
  )
}

function Crumbs({ repo, dir, onGo }: { repo: string; dir: string; onGo: (dir: string) => void }) {
  const parts = dir ? dir.split('/') : []
  return (
    <nav className="cd-crumbs" aria-label="Caminho">
      <button type="button" title={`Raiz de ${repo}`} onClick={() => onGo('')}>
        {repo.split('/').at(-1)}
      </button>
      {parts.map((part, i) => {
        const to = parts.slice(0, i + 1).join('/')
        return (
          <span key={to}>
            /
            <button type="button" title={`Abrir ${to}`} onClick={() => onGo(to)}>
              {part}
            </button>
          </span>
        )
      })}
    </nav>
  )
}

const KIND_LABEL: Record<CodeEntryJson['type'], string> = {
  dir: 'Pasta',
  file: 'Arquivo',
  link: 'Link',
  submodule: 'Submódulo',
}

function Entry({ entry, open, onOpen }: { entry: CodeEntryJson; open: boolean; onOpen: () => void }) {
  const isDir = entry.type === 'dir'
  const disabled = entry.type === 'submodule'
  return (
    <button
      type="button"
      className={`cd-entry${open ? ' on' : ''}${isDir ? ' dir' : ''}`}
      aria-current={open ? 'true' : undefined}
      disabled={disabled}
      title={disabled ? 'Submódulo: abra no repositório dele' : `${KIND_LABEL[entry.type]} ${entry.path}`}
      onClick={onOpen}
    >
      <V2Icon name={isDir ? 'chevron' : 'file'} />
      <span className="cd-name">{entry.name}</span>
      {!isDir && entry.size ? <span className="cd-size">{formatBytes(entry.size)}</span> : null}
    </button>
  )
}

function FileView(props: {
  path: string
  line: number | undefined
  file: CodeFileJson | null
  error: string | null
  loading: boolean
  onReload: () => void
}) {
  const { path, line, file, error } = props
  const deeplink = useMemberPref<EditorDeeplink>(DEEPLINK_PREF, NO_DEEPLINK)
  const [setting, setSetting] = useState(false)
  const toast = useToast()
  const editorUrl = deeplinkOf(deeplink.value, path, line)
  const projects = useProjects()
  const projectPath = projects.data?.projects.find((p) => p.key === getProject())?.path ?? ''
  return (
    <>
      <header className="cd-head">
        <span className="mono cd-path" title={path}>
          {path}
        </span>
        {file ? <span className="dim">{formatBytes(file.size)}</span> : null}
        <span className="cd-acts">
          <button
            type="button"
            className="btn sm"
            title="Copiar o caminho do arquivo"
            onClick={() =>
              void navigator.clipboard
                .writeText(path)
                .then(() => toast({ text: 'Caminho copiado.', tone: 'ok' }))
                .catch(() => toast({ text: 'Não consegui copiar.', tone: 'danger' }))
            }
          >
            <V2Icon name="copy" />
          </button>
          <button
            type="button"
            className="btn sm"
            title="Ler de novo do GitHub"
            disabled={props.loading}
            onClick={props.onReload}
          >
            <V2Icon name="refresh" />
          </button>
          {editorUrl ? (
            <a
              className="btn sm"
              href={editorUrl}
              title={`Abrir no ${deeplink.value.editor === 'cursor' ? 'Cursor' : 'VS Code'}`}
            >
              <V2Icon name="terminal" />
              <span className="lbl">Abrir no editor</span>
            </a>
          ) : null}
          <button
            type="button"
            className="btn sm"
            title={
              editorUrl ? 'Mudar o editor e a pasta do repositório' : 'Configurar o editor para abrir arquivos nele'
            }
            aria-expanded={setting}
            onClick={() => setSetting(!setting)}
          >
            <V2Icon name="gear" />
            {editorUrl ? null : <span className="lbl">Abrir no editor</span>}
          </button>
          {file ? (
            <a
              className="btn sm"
              href={file.webUrl}
              target="_blank"
              rel="noreferrer"
              title="Abrir este arquivo no GitHub"
            >
              <V2Icon name="ext" />
              <span className="lbl">Abrir no repositório</span>
            </a>
          ) : null}
        </span>
      </header>
      {setting ? (
        <DeeplinkForm
          // The project's local folder (Configurações › projeto) is where its repository usually is: offered first.
          initial={{ ...deeplink.value, root: deeplink.value.root || projectPath }}
          onCancel={() => setSetting(false)}
          onSave={(value) => {
            setSetting(false)
            void deeplink
              .set(value)
              .then(() => toast({ text: 'Editor salvo.', tone: 'ok' }))
              .catch(() => toast({ text: 'Não consegui salvar o editor.', tone: 'danger' }))
          }}
        />
      ) : null}
      {error ? (
        <div className="cd-err" role="alert">
          {error}
        </div>
      ) : !file ? (
        <div className="cd-loading" aria-busy="true">
          Lendo {path}…
        </div>
      ) : file.text === null ? (
        <div className="cd-pick">
          <V2Icon name="file" />
          <span>
            {file.withheld === 'binary'
              ? 'Arquivo binário: não dá para mostrar como texto.'
              : `Arquivo grande demais para o visualizador (${formatBytes(file.size)}).`}
          </span>
          <a
            className="btn sm"
            href={file.webUrl}
            target="_blank"
            rel="noreferrer"
            title="Abrir este arquivo no GitHub"
          >
            <V2Icon name="ext" />
            Abrir no repositório
          </a>
        </div>
      ) : (
        <div className="cd-editor">
          <CodeEditor path={path} text={file.text} line={line} label={`Conteúdo de ${path}`} />
        </div>
      )}
    </>
  )
}

function DeeplinkForm(props: {
  initial: EditorDeeplink
  onCancel: () => void
  onSave: (value: EditorDeeplink) => void
}) {
  const [editor, setEditor] = useState<EditorDeeplink['editor']>(
    props.initial.editor === 'none' ? 'vscode' : props.initial.editor,
  )
  const [root, setRoot] = useState(props.initial.root)
  return (
    <form
      className="cd-deeplink"
      onSubmit={(e) => {
        e.preventDefault()
        props.onSave({ editor, root: root.trim() })
      }}
    >
      <fieldset className="seg" aria-label="Editor">
        {EDITORS.map((ed) => (
          <button
            key={ed.id}
            type="button"
            className={editor === ed.id ? 'on' : ''}
            aria-pressed={editor === ed.id}
            title={`Abrir arquivos no ${ed.label}`}
            onClick={() => setEditor(ed.id)}
          >
            {ed.label}
          </button>
        ))}
      </fieldset>
      <label>
        Pasta do repositório nesta máquina
        <input
          value={root}
          spellCheck={false}
          placeholder="C:/Users/voce/Code/projeto"
          onChange={(e) => setRoot(e.target.value)}
        />
      </label>
      <button type="submit" className="btn sm cta" disabled={root.trim() === ''} title="Salvar o editor">
        Salvar
      </button>
      <button
        type="button"
        className="btn sm"
        title="Parar de mostrar Abrir no editor"
        onClick={() => props.onSave(NO_DEEPLINK)}
      >
        Desligar
      </button>
      <button type="button" className="btn sm" title="Fechar sem salvar" onClick={props.onCancel}>
        Cancelar
      </button>
    </form>
  )
}
