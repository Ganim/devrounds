import { useState } from 'react'
import type { PullRequestJson } from '../../data/contract.ts'
import {
  useConversations,
  useMemberPref,
  useMessagingStatus,
  useRequestReview,
  useReviewRequest,
} from '../../data/resources.ts'
import {
  Badge,
  Button,
  Dialog,
  ErrorBox,
  Field,
  Input,
  Mono,
  Section,
  Select,
  Stack,
  Text,
  Time,
  useToast,
} from '../../ui/index.ts'
import { REVIEW_PREF, type ReviewTarget, reviewPreview, safeHostLink } from './pulls.ts'

// "Ask for review" (P5-T23, parity row 30; cx-env pr-panel.ts publish): posts the RFR message to the team's chat as the
// signed-in person, once per head (control-plane notifications/review-request.ts). Where it goes is the member's pref
// REVIEW_PREF, chosen in the dialog the first time and changed from it later.
export function ReviewRequest({ pr }: { pr: PullRequestJson }) {
  const requests = useReviewRequest(pr.id)
  const action = useRequestReview(pr.id)
  const messaging = useMessagingStatus()
  const target = useMemberPref<ReviewTarget | null>(REVIEW_PREF, null)
  const toast = useToast()
  const [choosing, setChoosing] = useState(false)

  const posts = requests.data?.posts ?? []
  const current = posts.find((p) => p.current)
  // Names come from the chat list the Messages screen and the dialog already poll (one shared cached query), so the
  // section never adds a chat call of its own per render. Read only when there is an id to name and chat is ready.
  const named = useConversations(messaging.data?.ready === true && (target.value !== null || posts.length > 0))
  const labels = new Map((named.data?.conversations ?? []).map((c) => [c.id, c.label]))
  const why =
    pr.state !== 'open'
      ? `It is ${pr.state}.`
      : !pr.headSha
        ? 'Its head commit is not known yet.'
        : !safeHostLink(pr.url)
          ? 'Its page on the code host is not known yet.'
          : messaging.data && !messaging.data.ready
            ? `Messages are not set up: ${messaging.data.reason ?? 'no credential'}.`
            : null

  const post = async (conversation?: string) => {
    try {
      const answer = await action.request(conversation ? { conversation } : {})
      toast({
        text: answer.posted ? 'Review requested on chat.' : 'Already requested for this head.',
        tone: answer.posted ? 'ok' : 'info',
      })
    } catch {
      // Shown under the button by ErrorBox.
    }
  }

  return (
    <Section
      title="Review request"
      level={3}
      meta={
        target.value ? (
          <>
            Posts RFR to <Conversation id={target.value.conversation} labels={labels} /> as you, once per head.
          </>
        ) : (
          'Posts RFR to a chat conversation as you, once per head.'
        )
      }
      actions={
        current ? (
          <Badge tone="ok" dot>
            requested for this head
          </Badge>
        ) : (
          <span className="pulls-badges">
            {target.value ? (
              <Button size="sm" variant="ghost" onClick={() => setChoosing(true)}>
                Change
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="primary"
              icon="message-square"
              disabled={why !== null || action.pending}
              title={why ?? undefined}
              onClick={() => (target.value ? void post() : setChoosing(true))}
            >
              Ask for review
            </Button>
          </span>
        )
      }
    >
      <Stack gap="sm">
        {why && !current ? (
          <Text small muted>
            {why}
          </Text>
        ) : null}
        <ErrorBox error={action.error} />
        {posts.length === 0 ? (
          <Text small muted>
            Not requested yet.
          </Text>
        ) : (
          posts.map((p) => (
            <Text key={`${p.headSha}-${p.postedAt}`} small muted={!p.current}>
              <Mono>{p.headSha.slice(0, 7)}</Mono> to <Conversation id={p.conversation} labels={labels} />{' '}
              {p.postedAt ? <Time at={p.postedAt} /> : null}
              {p.url && safeHostLink(p.url) ? (
                <>
                  {' · '}
                  <a href={p.url} target="_blank" rel="noreferrer">
                    open the message
                  </a>
                </>
              ) : null}
            </Text>
          ))
        )}
      </Stack>
      {choosing ? (
        <TargetDialog
          pr={pr}
          initial={target.value}
          onClose={() => setChoosing(false)}
          onPost={async (next) => {
            setChoosing(false)
            await target.set(next).catch(() => undefined)
            await post(next.conversation)
          }}
        />
      ) : null}
    </Section>
  )
}

/** A chat conversation by its name (), or its id until the list answers or when it is not listed. */
function Conversation({ id, labels }: { id: string; labels: Map<string, string> }) {
  const label = labels.get(id)
  return label ? <strong title={id}>{label}</strong> : <Mono>{id}</Mono>
}

function TargetDialog({
  pr,
  initial,
  onClose,
  onPost,
}: {
  pr: PullRequestJson
  initial: ReviewTarget | null
  onClose: () => void
  onPost: (target: ReviewTarget) => void
}) {
  const list = useConversations(true)
  const [conversation, setConversation] = useState(initial?.conversation ?? '')
  const [mentions, setMentions] = useState((initial?.mentions ?? []).join(' '))
  const options = (list.data?.conversations ?? []).map((c) => ({ value: c.id, label: c.label }))
  const chosen = conversation || options[0]?.value || ''
  const ids = mentions.split(/[\s,]+/).filter((m) => m !== '')
  return (
    <Dialog
      open
      onClose={onClose}
      title="Ask for review"
      subtitle="Where the review request goes; saved for your next pull requests in this project."
      actions={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={chosen === ''}
            onClick={() => onPost({ conversation: chosen, mentions: ids })}
          >
            Post
          </Button>
        </>
      }
    >
      <Stack gap="md">
        <ErrorBox error={list.error} />
        <Field label="Conversation">
          {({ id, describedBy }) => (
            <Select
              id={id}
              aria-describedby={describedBy}
              value={chosen}
              onChange={(e) => setConversation(e.target.value)}
              options={options.length > 0 ? options : [{ value: '', label: 'Loading conversations…' }]}
            />
          )}
        </Field>
        <Field label="Mention" hint="Chat member ids to notify, separated by spaces (U0123ABCD).">
          {({ id, describedBy }) => (
            <Input
              id={id}
              aria-describedby={describedBy}
              value={mentions}
              onChange={(e) => setMentions(e.target.value)}
              placeholder="U0123ABCD U0456EFGH"
            />
          )}
        </Field>
        <Field label="Message">
          {({ id }) => (
            <pre id={id} className="pulls-preview">
              {reviewPreview(pr, ids)}
            </pre>
          )}
        </Field>
      </Stack>
    </Dialog>
  )
}
