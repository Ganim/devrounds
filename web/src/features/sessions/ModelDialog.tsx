import type { SessionJobTypeJson } from '../../data/contract.ts'
import { Combobox, Dialog, Mono } from '../../ui/index.ts'

/**
 * The model picker (cx-env `openModelPicker`, page-v2.html): the models the session's runtime takes, searched as you
 * type (prefix first), Enter or a click picks. A bottom sheet on a phone (Dialog). `current` is ticked.
 */
export function ModelDialog({
  open,
  onClose,
  jobType,
  current,
  subtitle,
  onPick,
}: {
  open: boolean
  onClose: () => void
  jobType: SessionJobTypeJson | undefined
  current: string | null
  subtitle: string
  onPick: (model: string) => void
}) {
  const models = jobType?.models ?? []
  return (
    <Dialog open={open} onClose={onClose} title="Model" subtitle={subtitle}>
      <Combobox
        label="Model"
        placeholder="Search models..."
        autoFocus
        items={models.map((m) => ({ value: m.id, label: m.name, hint: m.id }))}
        selected={current ?? undefined}
        empty={
          models.length === 0 ? (
            <>
              The runtime of <Mono>{jobType?.key ?? 'this job type'}</Mono> lists no models.
            </>
          ) : (
            'No model matches.'
          )
        }
        onSelect={(id) => {
          onClose()
          onPick(id)
        }}
      />
    </Dialog>
  )
}
