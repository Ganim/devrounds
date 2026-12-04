import { type ReactNode, useEffect, useRef, useState } from 'react'
import type { ProjectInputJson, ProjectSummaryJson } from '../../data/contract.ts'
import { hasDevicePref, setProject, useDevicePref } from '../../data/prefs.ts'
import { useProjectActions, useProjects } from '../../data/resources.ts'
import { useToast } from '../../ui/index.ts'
import { V2DialogHead } from '../../ui/v2/Dialog.tsx'
import { V2Icon } from '../../ui/v2/svg.tsx'

// The project picker the V2 header's `.proj` opens and its management dialogs, cx-env V2 (page-v2.html @44fc265
// openProjectPicker, openProjectCreate, openProjects, openProjectForm and the remove confirmation), same markup and
// copy; only the data is DevRounds' (P5-T124). Switching changes only the device pref the API paths are built from
// (data/prefs.ts): the session cookie is per member, not per project. A project's "Endereço", start commands and the
// skip-permissions box are what "Novo terminal" opens in it (sessions/defaults.ts); "Remover" archives it.

type Switch = (project: ProjectSummaryJson) => void
type View =
  | { kind: 'picker' }
  | { kind: 'create' }
  | { kind: 'list' }
  | { kind: 'form'; project: ProjectSummaryJson | null }
  | { kind: 'remove'; project: ProjectSummaryJson }

const NEW_COMMANDS = ['/reload-plugins']
const failText = (err: { code?: string; message: string }) => `${err.code ?? ''} ${err.message}`.trim()

function inputOf(form: HTMLFormElement): ProjectInputJson {
  const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement | HTMLTextAreaElement
  return {
    name: field('name').value.trim(),
    path: field('path').value.trim(),
    skipPermissions: (field('skip') as HTMLInputElement).checked,
    // cx-env keeps up to 5; blanks are dropped server-side (sessions/defaults.ts cleanCommands).
    startCommands: field('commands')
      .value.split('\n')
      .filter((c) => c.trim() !== '')
      .slice(0, 5),
  }
}

/**
 * A device that never picked a project, or whose project was removed, opens the tenant's default one (cx-env
 * `launcherDefaultId`). Without a default it keeps prefs.ts's fallback.
 */
export function useDefaultProject() {
  const current = useDevicePref('project')
  const projects = useProjects().data?.projects
  useEffect(() => {
    if (!projects) return
    const fallback = projects.find((p) => p.isDefault)
    if (!fallback || fallback.key === current) return
    if (!hasDevicePref('project') || !projects.some((p) => p.key === current)) setProject(fallback.key)
  }, [projects, current])
}

/** cx-env's `chip('padrão', 'ok')`. */
const DefaultChip = () => (
  <>
    {' '}
    <span className="chip ok">padrão</span>
  </>
)

/**
 * The fields of openProjectForm and openProjectCreate, in that order. The `{' '}` stand for the template's line breaks:
 * openProjectCreate's `.pdlg-card.form` lays them out as inline flow, where that whitespace decides the wrapping.
 */
function ProjectFields({ project }: { project: ProjectSummaryJson | null }) {
  return (
    <>
      <label className="dlg-label" htmlFor="project-name">
        Nome do projeto <span className="dim">(título da aba)</span>
      </label>{' '}
      <input
        className="dlg-input"
        id="project-name"
        name="name"
        defaultValue={project?.name ?? ''}
        placeholder="Clickmax"
        maxLength={40}
        autoComplete="off"
        required
      />{' '}
      <label className="dlg-label" htmlFor="project-path">
        Endereço do projeto
      </label>{' '}
      <input
        className="dlg-input"
        id="project-path"
        name="path"
        defaultValue={project?.path ?? ''}
        placeholder="C:\Users\…\monorepo"
        maxLength={260}
        autoComplete="off"
        required
      />{' '}
      <label className="dlg-check">
        <input type="checkbox" name="skip" defaultChecked={project?.skipPermissions ?? false} />
        <span>
          --dangerously-skip-permissions
          <div className="dim">O claude abre sem pedir permissão para cada ferramenta</div>
        </span>
      </label>{' '}
      <label className="dlg-label" htmlFor="project-commands">
        Comandos ao iniciar <span className="dim">(um por linha, até 5)</span>
      </label>{' '}
      <textarea
        className="dlg-input"
        id="project-commands"
        name="commands"
        rows={3}
        placeholder="/reload-plugins"
        spellCheck={false}
        defaultValue={(project ? project.startCommands : NEW_COMMANDS).join('\n')}
      />
    </>
  )
}

/**
 * The project name in the header; a click opens cx-env's "Escolha o projeto". `trigger` draws the caller's own button
 * (the V2 header's `.proj`, Configurações' `.pick`), wired to `toggle`.
 */
export function ProjectSwitcher({
  onSwitch,
  trigger,
}: {
  name: string
  onSwitch: Switch
  trigger: (open: boolean, toggle: () => void) => ReactNode
}) {
  const [view, setView] = useState<View | null>(null)
  const current = useDevicePref('project')
  const projects = useProjects().data?.projects ?? []
  const actions = useProjectActions()
  const toast = useToast()
  const ref = useRef<HTMLDialogElement>(null)
  const close = () => setView(null)

  useEffect(() => {
    const dlg = ref.current
    if (!dlg) return
    if (view && !dlg.open) dlg.showModal()
    else if (!view && dlg.open) dlg.close()
    if (view?.kind === 'form' || view?.kind === 'create') {
      const field = dlg.querySelector<HTMLInputElement>('input[name=name]')
      field?.focus()
      field?.select()
    }
  }, [view])

  const save = (key: string | null, body: ProjectInputJson, after: () => void, done: string) =>
    actions.save({ key, body }).then(
      () => {
        toast({ text: done, tone: 'ok' })
        after()
      },
      (err: { code?: string; message: string }) => toast({ text: `Projeto: ${failText(err)}`, tone: 'danger' }),
    )

  const pdlg = view?.kind === 'picker' || view?.kind === 'create'
  return (
    <>
      {trigger(view !== null, () => setView(view ? null : { kind: 'picker' }))}
      <dialog
        ref={ref}
        className={`dlg${pdlg ? ' pdlg' : ''}`}
        onClose={close}
        onClick={(e) => {
          if (e.target === e.currentTarget) close()
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') e.stopPropagation()
        }}
      >
        {view?.kind === 'picker' ? (
          <form method="dialog" className="pdlg-form" onSubmit={(e) => e.preventDefault()}>
            <div className="pdlg-head">
              <h3>Escolha o projeto</h3>
              <div className="sub2">
                Terminais, slots e ferramentas seguem o projeto escolhido; os outros continuam trabalhando.
              </div>
            </div>
            <div className="pdlg-card scroll">
              {projects.length === 0 ? <div className="none">Nenhum projeto.</div> : null}
              {projects.map((p) => {
                const on = p.key === current
                return (
                  <div className="prow2" key={p.key}>
                    <div className="l">
                      <div className="n">
                        {p.name}
                        {p.online > 0 ? (
                          <span
                            className="cnt"
                            title={`${p.online} ${p.online === 1 ? 'terminal em execução' : 'terminais em execução'}`}
                          >
                            {p.online}
                          </span>
                        ) : null}
                        {p.isDefault ? <DefaultChip /> : null}
                      </div>
                      <div className="p" title={p.path ?? ''}>
                        {p.path ?? ''}
                      </div>
                    </div>
                    {on ? (
                      <span className="pdlg-pick on">Selecionado</span>
                    ) : (
                      <button
                        type="button"
                        className="pdlg-pick"
                        onClick={() => {
                          close()
                          onSwitch(p)
                        }}
                      >
                        Selecionar
                      </button>
                    )}
                  </div>
                )
              })}
            </div>
            <div className="pdlg-foot">
              <button type="button" className="btn" onClick={() => setView({ kind: 'create' })}>
                <V2Icon name="plus" />
                Criar projeto
              </button>
              <button type="button" className="link" onClick={() => setView({ kind: 'list' })}>
                Gerenciar projetos
              </button>
            </div>
          </form>
        ) : null}

        {view?.kind === 'create' ? (
          <form
            method="dialog"
            className="pdlg-form"
            onSubmit={(e) => {
              e.preventDefault()
              const body = inputOf(e.currentTarget)
              void save(null, body, () => setView({ kind: 'picker' }), `Projeto ${body.name} adicionado.`)
            }}
          >
            <div className="pdlg-head">
              <h3>Criar projeto</h3>
              <div className="sub2">A pasta onde o botão «Novo terminal» abre o claude.</div>
            </div>
            <div className="pdlg-card form">
              <ProjectFields project={null} />
            </div>
            <div className="pdlg-foot">
              <button type="submit" className="btn" value="save" disabled={actions.pending}>
                Criar projeto
              </button>
              <button type="button" className="link" onClick={() => setView({ kind: 'picker' })}>
                Voltar
              </button>
            </div>
          </form>
        ) : null}

        {view?.kind === 'list' ? (
          <form method="dialog" className="dlg-form" onSubmit={(e) => e.preventDefault()}>
            <V2DialogHead
              title="Projetos"
              sub="O que o botão «Novo terminal» abre; o padrão vem primeiro e é o dos terminais filhos"
              onClose={close}
            />
            <div className="dlg-list scroll">
              {projects.length === 0 ? <div className="none">Nenhum projeto.</div> : null}
              {projects.map((p) => (
                <div className="prow" key={p.key}>
                  <div className="l">
                    <div className="n">
                      {p.name}
                      {p.isDefault ? <DefaultChip /> : null}
                    </div>
                    <div className="p">{p.path ?? ''}</div>
                  </div>
                  {p.isDefault ? null : (
                    <button
                      type="button"
                      className="iconbtn small"
                      title="Tornar padrão"
                      aria-label={`Tornar ${p.name} o projeto padrão`}
                      disabled={actions.pending}
                      onClick={() =>
                        void save(
                          p.key,
                          {
                            name: p.name,
                            path: p.path ?? '',
                            skipPermissions: p.skipPermissions,
                            startCommands: p.startCommands,
                            default: true,
                          },
                          () => setView({ kind: 'list' }),
                          `${p.name} agora é o projeto padrão.`,
                        )
                      }
                    >
                      <V2Icon name="star" />
                    </button>
                  )}
                  <button
                    type="button"
                    className="iconbtn small"
                    title="Editar"
                    aria-label={`Editar ${p.name}`}
                    onClick={() => setView({ kind: 'form', project: p })}
                  >
                    <V2Icon name="pencil" />
                  </button>
                  {p.isDefault ? null : (
                    <button
                      type="button"
                      className="iconbtn small"
                      title="Remover"
                      aria-label={`Remover ${p.name}`}
                      onClick={() => setView({ kind: 'remove', project: p })}
                    >
                      <V2Icon name="trash" />
                    </button>
                  )}
                </div>
              ))}
            </div>
            <div className="dlg-actions">
              <button type="button" className="btn" onClick={() => setView({ kind: 'form', project: null })}>
                <V2Icon name="plus" />
                Adicionar projeto
              </button>
            </div>
          </form>
        ) : null}

        {view?.kind === 'form' ? (
          <form
            method="dialog"
            className="dlg-form"
            key={view.project?.key ?? ''}
            onSubmit={(e) => {
              e.preventDefault()
              const p = view.project
              const body = inputOf(e.currentTarget)
              void save(
                p?.key ?? null,
                body,
                () => setView({ kind: 'list' }),
                p ? 'Projeto salvo.' : `Projeto ${body.name} adicionado.`,
              )
            }}
          >
            <V2DialogHead
              title={view.project ? `Projeto ${view.project.name}` : 'Novo projeto'}
              sub="O que o botão «Novo terminal» abre"
              onClose={close}
            />
            <ProjectFields project={view.project} />
            <div className="dlg-actions">
              <button type="button" className="btn" onClick={() => setView({ kind: 'list' })}>
                Voltar
              </button>
              <button type="submit" className="btn cta" value="save" disabled={actions.pending}>
                Salvar
              </button>
            </div>
          </form>
        ) : null}

        {view?.kind === 'remove' ? (
          <form
            method="dialog"
            className="dlg-form"
            onSubmit={(e) => {
              e.preventDefault()
              const p = view.project
              actions.remove({ key: p.key }).then(
                () => {
                  toast({ text: 'Projeto removido.', tone: 'ok' })
                  setView({ kind: 'list' })
                },
                (err: { code?: string; message: string }) =>
                  toast({ text: `Remover projeto: ${failText(err)}`, tone: 'danger' }),
              )
            }}
          >
            <V2DialogHead
              title={`Remover ${view.project.name}?`}
              sub={`Sai só da lista do «Novo terminal»; a pasta ${view.project.path ?? ''} fica como está.`}
            />
            <div className="dlg-actions">
              <button type="button" className="btn" onClick={() => setView({ kind: 'list' })}>
                Cancelar
              </button>
              <button type="submit" className="btn danger" value="remove" disabled={actions.pending}>
                Remover
              </button>
            </div>
          </form>
        ) : null}
      </dialog>
    </>
  )
}
