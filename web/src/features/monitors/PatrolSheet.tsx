import type { PatrolReviewJson } from '../../data/contract.ts'
import { KeyValues, Mono, Stack, Text } from '../../ui/index.ts'
import { extraViewRows, type SheetRow, sheetRows } from './monitors.ts'

const items = (rows: SheetRow[]) =>
  rows.map((r) => ({
    key: r.key,
    label: r.label,
    value: r.mono ? <Mono>{r.value}</Mono> : r.value,
  }))

/**
 * One patrol version as a person confirms it: the sentence it came from, then every field that drives a run, as
 * `devrounds patrol show` prints them, and any field the server added that this screen does not lay out yet.
 */
export function PatrolSheet({ review }: { review: PatrolReviewJson }) {
  const extra = extraViewRows(review)
  return (
    <Stack gap="sm">
      {review.request ? (
        <Text>
          <span className="monitors-quote">“{review.request}”</span>
        </Text>
      ) : (
        <Text muted>Stored from a file, with no request.</Text>
      )}
      <KeyValues label={`Patrol ${review.key} version ${review.version}`} items={items(sheetRows(review))} />
      {extra.length > 0 ? <KeyValues label="Other fields" items={items(extra)} /> : null}
    </Stack>
  )
}
