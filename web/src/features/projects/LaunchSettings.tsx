import { Fragment } from 'react'
import type { SessionLaunchJson } from '../../data/contract.ts'
import { useMachines, useSessionDefaults, useSessionJobTypes, useSetSessionDefaults } from '../../data/resources.ts'
import { useToast } from '../../ui/index.ts'
import { V2Dialog } from '../../ui/v2/Dialog.tsx'

// The project's advanced setting (P5-T45): what "Novo terminal" opens in one click (`devrounds session defaults`,
// sessions/defaults.ts). Never asked before a launch; set once here, in the fields of cx-env's project form
// (page-v2.html `openProjectForm`: folder, start commands) plus what a DevRounds launch also picks (job type, machine,
// model). Without a setting a launch repeats the newest session, which the form shows as its starting values.

const MAX_COMMANDS = 20

export function LaunchSettings({ open, onClose }: { open: boolean; onClose: () => void }) {
  const defaults = useSessionDefaults()
  const jobTypes = useSessionJobTypes().data?.jobTypes ?? []
  const machines = useMachines().data ?? []
  const setter = useSetSessionDefaults()
  const toast = useToast()
  const saved = defaults.data?.defaults ?? null
  const start: SessionLaunchJson | null = saved ?? defaults.data?.launch ?? null
  const jobType = jobTypes.find((t) => t.key === start?.jobType) ?? jobTypes[0]
  const failed = (err: { code?: string; message: string }) =>
    toast({ text: `Configuração avançada: ${`${err.code ?? ''} ${err.message}`.trim()}`, tone: 'danger' })

  const submit = (form: HTMLFormElement) => {
    const field = (name: string) => (form.elements.namedItem(name) as HTMLInputElement | null)?.value.trim() ?? ''
    const commands = field('commands')
      .split('\n')
      .map((c) => c.trim())
      .filter(Boolean)
      .slice(0, MAX_COMMANDS)
    setter
      .save({
        jobType: field('jobType'),
        cwd: field('cwd'),
        machine: field('machine') || null,
        model: field('model') || null,
        startCommands: commands,
      })
      .then(() => toast({ text: 'Configuração salva.', tone: 'ok' }), failed)
  }

  return (
    <V2Dialog
      open={open}
      onClose={onClose}
      title="Configuração avançada"
      sub="O que o botão «Novo terminal» abre neste projeto, sem perguntar nada antes"
      action="Salvar"
      onSubmit={submit}
    >
      {/* Keyed by the loaded values, so the fields start from them once they arrive. */}
      <Fragment key={`${start?.jobType}|${start?.cwd}|${jobTypes.length}|${machines.length}`}>
        <label className="dlg-label" htmlFor="launch-job-type">
          Tipo de sessão
        </label>
        <select className="dlg-input" id="launch-job-type" name="jobType" defaultValue={jobType?.key} required>
          {jobTypes.map((t) => (
            <option key={t.key} value={t.key}>
              {t.key}
            </option>
          ))}
        </select>
        <label className="dlg-label" htmlFor="launch-cwd">
          Endereço do projeto
        </label>
        <input
          className="dlg-input"
          id="launch-cwd"
          name="cwd"
          defaultValue={start?.cwd ?? ''}
          placeholder="C:\Users\…\monorepo"
          maxLength={1000}
          autoComplete="off"
          required
        />
        <label className="dlg-label" htmlFor="launch-machine">
          Máquina <span className="dim">(qualquer uma livre, se vazio)</span>
        </label>
        <select className="dlg-input" id="launch-machine" name="machine" defaultValue={start?.machine ?? ''}>
          <option value="">Qualquer máquina</option>
          {machines.map((m) => (
            <option key={m.id} value={m.name}>
              {m.name}
            </option>
          ))}
        </select>
        <label className="dlg-label" htmlFor="launch-model">
          Modelo <span className="dim">(o do tipo de sessão, se vazio)</span>
        </label>
        <select className="dlg-input" id="launch-model" name="model" defaultValue={start?.model ?? ''}>
          <option value="">{jobType?.model ? `Padrão (${jobType.model})` : 'Padrão'}</option>
          {(jobType?.models ?? []).map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </select>
        <label className="dlg-label" htmlFor="launch-commands">
          Comandos ao iniciar <span className="dim">(um por linha, até {MAX_COMMANDS})</span>
        </label>
        <textarea
          className="dlg-input"
          id="launch-commands"
          name="commands"
          rows={3}
          placeholder="/reload-plugins"
          spellCheck={false}
          defaultValue={(start?.startCommands ?? []).join('\n')}
        />
      </Fragment>
      {saved ? (
        <div className="dlg-actions">
          <button
            type="button"
            className="btn"
            onClick={() => {
              setter.save(null).then(onClose, failed)
            }}
          >
            Esquecer a configuração
          </button>
        </div>
      ) : null}
    </V2Dialog>
  )
}
