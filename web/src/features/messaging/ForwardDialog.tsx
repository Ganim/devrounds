import { useState } from 'react'
import type { ChatMessageJson, ConversationRowJson } from '../../data/contract.ts'
import { Button, Dialog, Field, Select, Stack, Text, Textarea } from '../../ui/index.ts'

/**
 * Forward a message: pick where, add a comment if wanted. The service shows the message's link as the quoted message,
 * so the forward is a new message holding that link, sent as the user.
 */
export function ForwardDialog({
  message,
  conversations,
  onClose,
  onForward,
}: {
  message: ChatMessageJson | null
  conversations: ConversationRowJson[]
  onClose: () => void
  onForward: (target: string, comment: string) => Promise<boolean>
}) {
  const [target, setTarget] = useState('')
  const [comment, setComment] = useState('')
  const [sending, setSending] = useState(false)
  const chosen = target || conversations[0]?.id || ''
  const close = () => {
    setComment('')
    onClose()
  }
  return (
    <Dialog
      open={message !== null}
      onClose={close}
      title="Forward message"
      subtitle={message ? `From ${message.author}` : undefined}
      actions={
        <>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button
            variant="primary"
            icon="forward"
            disabled={sending || chosen === ''}
            onClick={async () => {
              setSending(true)
              const done = await onForward(chosen, comment.trim())
              setSending(false)
              if (done) close()
            }}
          >
            Forward
          </Button>
        </>
      }
    >
      <Stack gap="md">
        {message ? (
          <blockquote className="msg-quote">
            <Text small muted>
              {message.author}
            </Text>
            <Text>{message.text}</Text>
          </blockquote>
        ) : null}
        <Field label="To">
          {({ id }) => (
            <Select
              id={id}
              options={conversations.map((c) => ({ value: c.id, label: c.label }))}
              value={chosen}
              onChange={(event) => setTarget(event.target.value)}
            />
          )}
        </Field>
        <Field label="Comment" hint="Optional; sent before the link.">
          {({ id, describedBy }) => (
            <Textarea
              id={id}
              aria-describedby={describedBy}
              rows={3}
              value={comment}
              onChange={(event) => setComment(event.target.value)}
            />
          )}
        </Field>
      </Stack>
    </Dialog>
  )
}
