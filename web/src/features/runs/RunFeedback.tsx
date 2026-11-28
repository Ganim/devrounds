import { useState } from 'react'
import type { ApiError } from '../../data/http.ts'
import { useRateRun, useRunFeedback } from '../../data/resources.ts'
import {
  Badge,
  Button,
  ErrorBox,
  Field,
  Section,
  Stack,
  Text,
  Textarea,
  Time,
  Toolbar,
  useToast,
} from '../../ui/index.ts'

const MAX_NOTE = 2000

// The member's verdict on an ended run (P5-T26): good or bad, with an optional note saying why. A click on a rating
// saves it with the note as typed; another click on the same rating takes it back. Metrics counts the runs rated bad
// per job type, so this is where a person marks work that passed its checks but was still wrong.
export function RunFeedback({ runId }: { runId: string }) {
  const feedback = useRunFeedback(runId)
  const entries = feedback.data?.entries ?? []
  const mine = entries.find((e) => e.mine) ?? null
  const others = entries.filter((e) => !e.mine)
  return (
    <Section title="Feedback" meta="Your rating of this run. Metrics counts the runs rated bad per job type.">
      <ErrorBox error={feedback.error} />
      {feedback.data ? <RateForm key={mine?.updatedAt ?? 'none'} runId={runId} mine={mine} /> : null}
      {others.length > 0 ? (
        <Stack as="ul" gap="sm">
          {others.map((e) => (
            <li key={`${e.member}-${e.updatedAt}`}>
              <Text>
                <Badge tone={e.rating === 'good' ? 'ok' : 'danger'}>{e.rating}</Badge> {e.member} ·{' '}
                <Text as="span" muted>
                  <Time at={e.updatedAt} />
                </Text>
              </Text>
              {e.note ? <Text muted>{e.note}</Text> : null}
            </li>
          ))}
        </Stack>
      ) : null}
    </Section>
  )
}

function RateForm({ runId, mine }: { runId: string; mine: { rating: 'good' | 'bad'; note: string | null } | null }) {
  const [note, setNote] = useState(mine?.note ?? '')
  const action = useRateRun()
  const toast = useToast()
  const fail = (err: ApiError) =>
    toast({ text: `${err.code} ${err.message}${err.hint ? ` ${err.hint}` : ''}`, tone: 'danger' })
  const rate = (rating: 'good' | 'bad' | null) =>
    action
      .rate({ id: runId, rating, note })
      .then(() => toast({ text: rating === null ? 'Rating removed.' : `Rated ${rating}.`, tone: 'ok' }), fail)
  const tooLong = note.length > MAX_NOTE
  const noteChanged = (mine?.note ?? '') !== note.trim()
  return (
    <Stack gap="sm">
      <Toolbar label="Rate this run">
        <Button
          size="sm"
          icon="thumbs-up"
          variant={mine?.rating === 'good' ? 'primary' : 'default'}
          aria-pressed={mine?.rating === 'good'}
          disabled={action.pending || tooLong}
          onClick={() => rate(mine?.rating === 'good' ? null : 'good')}
        >
          Good
        </Button>
        <Button
          size="sm"
          icon="thumbs-down"
          variant={mine?.rating === 'bad' ? 'danger' : 'default'}
          aria-pressed={mine?.rating === 'bad'}
          disabled={action.pending || tooLong}
          onClick={() => rate(mine?.rating === 'bad' ? null : 'bad')}
        >
          Bad
        </Button>
        {mine && noteChanged ? (
          <Button size="sm" variant="ghost" disabled={action.pending || tooLong} onClick={() => rate(mine.rating)}>
            Save note
          </Button>
        ) : null}
      </Toolbar>
      <Field
        label="Note (optional)"
        hint={mine ? undefined : 'Saved with the rating.'}
        error={tooLong ? `At most ${MAX_NOTE} characters.` : null}
      >
        {({ id, describedBy }) => (
          <Textarea
            id={id}
            aria-describedby={describedBy}
            rows={2}
            value={note}
            invalid={tooLong}
            placeholder="What was wrong or right with this run"
            onChange={(event) => setNote(event.target.value)}
          />
        )}
      </Field>
    </Stack>
  )
}
