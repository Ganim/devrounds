import { useEffect } from 'react'
import { usePullRequest } from '../data/resources.ts'

// `#/pulls/<row id>`: links from before the PRs screen, and the control plane's own, name a pull request by its row
// id, while cx-env's PRs screen (`#prs/<number>`) names it by number. The row is read once and the hash replaced, so
// Back skips this step (P5-T59).
export function PullRedirect({ pullId }: { pullId: string }) {
  const pull = usePullRequest(pullId)
  const number = pull.data?.pullRequest.number
  const failed = pull.error !== null
  useEffect(() => {
    if (number !== undefined) location.replace(`#prs/${number}`)
    else if (failed) location.replace('#prs')
  }, [number, failed])
  return null
}
