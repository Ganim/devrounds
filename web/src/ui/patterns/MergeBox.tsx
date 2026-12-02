import { MERGE_METHODS, type MergeMethodName, type MergeReadiness } from '../../lib/merge.ts'
import { Banner } from '../primitives/Banner.tsx'
import { Button } from '../primitives/Button.tsx'
import { ErrorBox, type ShownError } from '../primitives/ErrorBox.tsx'
import { Segmented } from '../primitives/Segmented.tsx'
import './MergeBox.css'

/**
 * The merge box of a pull request (cx-env merge box): what stops or warns about a merge, the method, and a Merge
 * button that confirms by a second click like every destructive web action. `done` replaces the button once the code
 * host said it merged; the pull request's own state follows when the host's webhook arrives.
 */
export function MergeBox({
  readiness,
  method,
  onMethod,
  onMerge,
  pending,
  error,
  done,
}: {
  readiness: MergeReadiness
  method: MergeMethodName
  onMethod: (method: MergeMethodName) => void
  onMerge: () => void
  pending: boolean
  error: ShownError | null
  done: string | null
}) {
  return (
    <div className="dr-mergebox">
      {readiness.blocked ? <Banner tone="warn">{readiness.blocked}</Banner> : null}
      {readiness.warnings.length > 0 ? (
        <ul className="dr-mergebox__warnings">
          {readiness.warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      ) : null}
      {done ? (
        <Banner tone="ok">{done}</Banner>
      ) : (
        <div className="dr-mergebox__actions">
          <Segmented
            label="Merge method"
            options={MERGE_METHODS.map((m) => ({ value: m.value, label: m.label }))}
            value={method}
            onChange={onMethod}
          />
          <Button
            variant="primary"
            icon="git-merge"
            confirm="Click again to merge"
            disabled={readiness.blocked !== null || pending}
            onClick={onMerge}
          >
            {pending ? 'Merging…' : 'Merge'}
          </Button>
        </div>
      )}
      <ErrorBox error={error} />
    </div>
  )
}
