import { type Static, Type } from '@sinclair/typebox'

/**
 * The agent's AskUserQuestion dialog, answered from the session panel's question card (cx-env questionCard, P5-T119).
 * The terminal agent's PreToolUse hook (`devrounds session hook ask`) reports the questions and waits; a member's
 * answer reaches it as the tool's own input (`answers`), so the agent never shows the dialog in the hidden console.
 * Kept in the session's telemetry jsonb under `question` until the tool ran (`asked`) or a later hook clears it.
 */
export const AskedQuestions = Type.Array(
  Type.Object(
    {
      question: Type.String({ maxLength: 2000 }),
      header: Type.Optional(Type.String({ maxLength: 200 })),
      options: Type.Array(
        Type.Object(
          {
            label: Type.String({ maxLength: 500 }),
            description: Type.Optional(Type.String({ maxLength: 2000 })),
          },
          { additionalProperties: true },
        ),
        { maxItems: 20 },
      ),
      multiSelect: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: true },
  ),
  { minItems: 1, maxItems: 10 },
)

export const QuestionReport = Type.Object(
  { id: Type.String({ minLength: 1, maxLength: 200 }), questions: AskedQuestions },
  { additionalProperties: false },
)

// The question text keys the answers, as AskUserQuestion's `answers` does; a multi-select answer joins its labels
// with ", " (the tool's own format).
export const QuestionAnswers = Type.Record(
  Type.String({ maxLength: 2000 }),
  Type.String({ minLength: 1, maxLength: 4000 }),
)

export type AskedQuestion = Static<typeof AskedQuestions>[number]
export type QuestionAnswersInput = Static<typeof QuestionAnswers>

export type StoredQuestion = {
  id: string
  askedAt: string
  questions: AskedQuestion[]
  answers: QuestionAnswersInput | null
}
