import type { PatrolReviewJson } from '../../data/contract.ts'
import { extraViewRows, type SheetRow, sheetRows } from './monitors.ts'

function Rows({ rows }: { rows: SheetRow[] }) {
  return (
    <dl className="sl-kv">
      {rows.map((r) => (
        <div key={r.key} className="ptl-kv-row">
          <dt>{r.label}</dt>
          <dd>{r.mono ? <span className="mono">{r.value}</span> : r.value}</dd>
        </div>
      ))}
    </dl>
  )
}

/**
 * One patrol version as a person confirms it: the sentence it came from, then every field that drives a run, and any
 * field the server added that this section does not lay out yet. Nothing a run uses is folded away.
 */
export function PatrolSheet({ review }: { review: PatrolReviewJson }) {
  const extra = extraViewRows(review)
  return (
    <>
      {review.request ? (
        <div className="sl-note">
          <span className="ptl-quote">“{review.request}”</span>
        </div>
      ) : (
        <div className="sl-note">Esta versão veio de um arquivo, sem pedido escrito.</div>
      )}
      <Rows rows={sheetRows(review)} />
      {extra.length > 0 ? <Rows rows={extra} /> : null}
    </>
  )
}
