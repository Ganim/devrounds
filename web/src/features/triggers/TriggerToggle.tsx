import { useState } from 'react'
import type { TriggerJson } from '../../data/contract.ts'
import type { useTriggerToggle } from '../../data/resources.ts'
import { Button, type ButtonVariant, Dialog, Text, useToast } from '../../ui/index.ts'

/**
 * Pause at once, or resume after a confirmation: resuming makes the trigger's flow runs act as whoever resumes it, not
 * as the member who set it last (setTriggerEnabled), so the dialog says so before anything changes. `action` is the
 * caller's, which shows its error.
 */
export function TriggerToggle({
  trigger,
  action,
  variant = 'default',
}: {
  trigger: TriggerJson
  action: ReturnType<typeof useTriggerToggle>
  variant?: ButtonVariant
}) {
  const toast = useToast()
  const [confirming, setConfirming] = useState(false)
  const toggle = () =>
    action.toggle(trigger).then(
      (saved) => toast({ text: `${saved.key} ${saved.enabled ? 'resumed' : 'paused'}.`, tone: 'ok' }),
      () => {},
    )
  return (
    <>
      <Button
        size="sm"
        variant={variant}
        icon={trigger.enabled ? 'pause' : 'play'}
        disabled={action.pending}
        onClick={() => (trigger.enabled ? toggle() : setConfirming(true))}
      >
        {trigger.enabled ? 'Pause' : 'Resume'}
      </Button>
      <Dialog
        open={confirming}
        onClose={() => setConfirming(false)}
        title={`Resume ${trigger.key}?`}
        actions={
          <>
            <Button variant="ghost" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              icon="play"
              disabled={action.pending}
              onClick={() => {
                setConfirming(false)
                void toggle()
              }}
            >
              Resume as me
            </Button>
          </>
        }
      >
        <Text>
          Its flow runs will act as you from now on, not as {trigger.updatedBy}, who set it last. Pausing it again keeps
          you as the member they act as.
        </Text>
      </Dialog>
    </>
  )
}
