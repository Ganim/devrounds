import { useEffect, useState } from 'react'
import type { SessionLaunchJson } from '../../data/contract.ts'
import { useMachines, useSessionDefaults, useSessionJobTypes, useSetSessionDefaults } from '../../data/resources.ts'
import { useToast } from '../../ui/index.ts'
import { EmptyState } from '../../ui/v2/EmptyState.tsx'
import { settingsHref } from '../../ui/v2/settings.tsx'
import { SettingRow, SettingRows } from '../../ui/v2/settings-rows.tsx'

// The project's advanced setting (P5-T45): what "Novo terminal" opens in one click (sessions/defaults.ts). Never asked
// before a launch; set here once, in Configurações › Projeto (P5-T68), each field saved the moment it changes. Without
// a saved setting a launch repeats the newest session, which the fields show as their starting values.

const MAX_COMMANDS = 20

type Draft = { jobType: string; cwd: string; machine: string | null; model: string | null; startCommands: string[] }

const draftOf = (start: SessionLaunchJson | null, fallbackJobType: string): Draft => ({
  jobType: start?.jobType ?? fallbackJobType,
  cwd: start?.cwd ?? '',
  machine: start?.machine ?? null,
  model: start?.model ?? null,
  startCommands: start?.startCommands ?? [],
})

const failText = (err: { code?: string; message: string }) => `${err.code ?? ''} ${err.message}`.trim()

/** The old entry points (the project switcher's "Configuração avançada") open the section instead of a dialog. */
export function LaunchSettings({ open, onClose }: { open: boolean; onClose: () => void }) {
  useEffect(() => {
    if (!open) return
    location.hash = settingsHref('projeto')
    onClose()
  }, [open, onClose])
  return null
}

export function LaunchFields() {
  const defaults = useSessionDefaults()
  const jobTypes = useSessionJobTypes().data?.jobTypes ?? []
  const machines = useMachines().data ?? []
  const setter = useSetSessionDefaults()
  const toast = useToast()
  const saved = defaults.data?.defaults ?? null
  const start: SessionLaunchJson | null = saved ?? defaults.data?.launch ?? null
  const loadedKey = `${start?.jobType}|${start?.cwd}|${start?.machine}|${start?.model}|${start?.startCommands.join('\n')}`
  const [draft, setDraft] = useState<Draft>(() => draftOf(start, jobTypes[0]?.key ?? ''))
  const [shownKey, setShownKey] = useState(loadedKey)
  // A newer setting from the server (another tab, the first load) replaces the fields.
  if (shownKey !== loadedKey || (draft.jobType === '' && jobTypes.length > 0)) {
    setShownKey(loadedKey)
    setDraft(draftOf(start, jobTypes[0]?.key ?? ''))
  }

  if (!defaults.data && !defaults.error) return null
  if (jobTypes.length === 0) {
    return (
      <EmptyState
        size="section"
        art="terminal"
        title="Nenhum tipo de terminal neste projeto"
        text="Um tipo de terminal diz qual agente abre e em que máquina. Ele chega com o roadmap do projeto."
        action={{ label: 'Ver o plano', href: '#plano' }}
      />
    )
  }

  const jobType = jobTypes.find((t) => t.key === draft.jobType) ?? jobTypes[0]
  const save = (next: Draft, what: string) => {
    setDraft(next)
    if (next.cwd.trim() === '') {
      toast({ text: 'Informe a pasta do projeto para salvar.', tone: 'warn' })
      return
    }
    setter.save({ ...next, cwd: next.cwd.trim() }).then(
      () => toast({ text: `${what} salvo.`, tone: 'ok' }),
      (err: { code?: string; message: string }) => toast({ text: `Não salvou: ${failText(err)}`, tone: 'danger' }),
    )
  }
  const commandsText = draft.startCommands.join('\n')

  return (
    <SettingRows>
      <SettingRow label="Agente" hint="O tipo de terminal que abre." htmlFor="launch-job-type">
        <select
          id="launch-job-type"
          value={jobType?.key}
          disabled={setter.pending}
          onChange={(e) => save({ ...draft, jobType: e.target.value, model: null }, 'Agente')}
        >
          {jobTypes.map((t) => (
            <option key={t.key} value={t.key}>
              {t.key}
            </option>
          ))}
        </select>
      </SettingRow>
      <SettingRow label="Modelo" hint="Trocado logo depois que o terminal abre." htmlFor="launch-model">
        <select
          id="launch-model"
          value={draft.model ?? ''}
          disabled={setter.pending}
          onChange={(e) => save({ ...draft, model: e.target.value || null }, 'Modelo')}
        >
          <option value="">{jobType?.model ? `Padrão (${jobType.model})` : 'Padrão do agente'}</option>
          {(jobType?.models ?? []).map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </select>
      </SettingRow>
      <SettingRow label="Máquina" hint="Sem escolha, a primeira máquina livre." htmlFor="launch-machine">
        <select
          id="launch-machine"
          value={draft.machine ?? ''}
          disabled={setter.pending}
          onChange={(e) => save({ ...draft, machine: e.target.value || null }, 'Máquina')}
        >
          <option value="">A primeira livre</option>
          {machines.map((m) => (
            <option key={m.id} value={m.name}>
              {m.name}
            </option>
          ))}
        </select>
      </SettingRow>
      <SettingRow label="Pasta" hint="Onde o terminal abre, na máquina." htmlFor="launch-cwd">
        <input
          id="launch-cwd"
          type="text"
          value={draft.cwd}
          placeholder="C:\Users\…\projeto"
          maxLength={1000}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => setDraft({ ...draft, cwd: e.target.value })}
          onBlur={(e) => {
            if (e.target.value.trim() !== (start?.cwd ?? '')) save({ ...draft, cwd: e.target.value }, 'Pasta')
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur()
          }}
        />
      </SettingRow>
      <SettingRow
        wide
        label="Comandos ao abrir"
        hint={`Um por linha, até ${MAX_COMMANDS}: entram em ordem assim que o terminal abre.`}
        htmlFor="launch-commands"
      >
        <textarea
          id="launch-commands"
          rows={3}
          value={commandsText}
          placeholder="/reload-plugins"
          spellCheck={false}
          onChange={(e) => setDraft({ ...draft, startCommands: e.target.value.split('\n') })}
          onBlur={(e) => {
            const commands = e.target.value
              .split('\n')
              .map((c) => c.trim())
              .filter(Boolean)
              .slice(0, MAX_COMMANDS)
            if (commands.join('\n') !== (start?.startCommands ?? []).join('\n'))
              save({ ...draft, startCommands: commands }, 'Comandos')
          }}
        />
      </SettingRow>
    </SettingRows>
  )
}

/** Drops the saved setting: "Novo terminal" goes back to repeating the newest terminal. */
export function useForgetLaunch() {
  const setter = useSetSessionDefaults()
  const toast = useToast()
  return {
    pending: setter.pending,
    forget: () =>
      setter.save(null).then(
        () => toast({ text: 'O Novo terminal volta a repetir o último terminal.', tone: 'ok' }),
        (err: { code?: string; message: string }) => toast({ text: `Não salvou: ${failText(err)}`, tone: 'danger' }),
      ),
  }
}
