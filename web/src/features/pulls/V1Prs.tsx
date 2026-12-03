import { type ReactElement, type RefObject, useEffect, useMemo, useRef, useState } from 'react'
import type { PullRequestJson } from '../../data/contract.ts'
import {
  mergePullRequestOf,
  refreshPullRequests,
  requestReviewOf,
  startPullRequestRoundOf,
  useMemberPref,
  usePullRequestConflicts,
  usePullRequests,
  useTraceTagRuns,
} from '../../data/resources.ts'
import { MERGE_METHOD_PREF, methodOf } from '../../lib/merge.ts'
import { showTagOnTrace } from '../../lib/trace-view.ts'
import { useV1Toast, type V1Panel, V1PanelTitle } from '../../ui/v1/kit.tsx'
import { htmlOf } from '../../ui/v2/html.tsx'
import {
  dkPage,
  dkSide,
  type PrRow,
  prConflictsOf,
  prFilter,
  prGroup,
  prsDetailHtml,
  prsListHtml,
  rowOf,
} from './prs-html.ts'
import { REVIEW_PREF, type ReviewTarget } from './pulls.ts'

// The PRs screen of the V1 page (P5-T56): cx-env page.html @7d69dd2 `prsScreen` / `prsDetailScreen` drawn from
// prs-html.ts, with its clicks handled once on the screen's root through the same `data-prs-*` attributes. The list is
// the project's open pull requests plus the ones merged or closed in the last 7 days, as cx-env's panel.

// The route's cap: the open ones and the most recently changed others.
const LIMIT = 200
const RECENT_MS = 7 * 86_400_000
const OPEN = new URLSearchParams({ state: 'open', limit: String(LIMIT) })
const ALL = new URLSearchParams({ state: 'all', limit: String(LIMIT) })

/** Module state, as cx-env's: the search, the chip and the selection survive opening a PR and coming back. */
let query = ''
let filter = 'all'
const selected = new Set<number>()

function usePrRows(): { rows: PrRow[] | null; error: string | null; byNumber: Map<number, PullRequestJson> } {
  const open = usePullRequests(OPEN)
  const all = usePullRequests(ALL)
  return useMemo(() => {
    const error = open.error?.message ?? all.error?.message ?? null
    if (!open.data || !all.data) return { rows: null, error, byNumber: new Map() }
    const now = Date.now()
    const recent = all.data.pullRequests.filter(
      (p) => p.state !== 'open' && now - Date.parse(p.lastEventAt) <= RECENT_MS,
    )
    const list = [...open.data.pullRequests, ...recent]
    // A number names one pull request in the panel (cx-env has one repository); an open one wins over an older one.
    const byNumber = new Map<number, PullRequestJson>()
    for (const p of list) if (!byNumber.has(p.number)) byNumber.set(p.number, p)
    return { rows: [...byNumber.values()].map(rowOf), error, byNumber }
  }, [open.data, all.data, open.error, all.error])
}

/** Why "Mergear" is off, in the panel's words (lib/merge.ts mergeReadiness says the same in English for the old page). */
function mergeWhy(p: PullRequestJson): string | null {
  if (p.state !== 'open') return 'A PR não está aberta.'
  if (p.draft) return 'É um rascunho: marque como pronta no GitHub.'
  if (!p.headSha) return 'O último commit ainda não é conhecido.'
  if (p.mergeable === false) return 'Conflito com a base: resolva na branch e faça push.'
  if (p.ci === 'failure') return 'CI vermelho no último commit.'
  if (p.review === 'changes_requested') return 'Pediram mudanças.'
  if (p.ci === 'pending') return 'O CI ainda está rodando.'
  if (p.review !== 'approved') return 'Ainda sem aprovação.'
  if (p.behind) return 'Atrás da base: atualize a branch.'
  return null
}

/** The screen's clicks and fields, through the markup's `data-prs-*` attributes (cx-env's document listeners). */
function usePrsEvents(
  root: RefObject<HTMLDivElement | null>,
  byNumber: Map<number, PullRequestJson>,
  rows: PrRow[] | null,
  redraw: () => void,
) {
  const toast = useV1Toast()
  const method = methodOf(useMemberPref<string>(MERGE_METHOD_PREF, 'squash').value)
  const live = useRef({ byNumber, rows, method, toast, redraw })
  live.current = { byNumber, rows, method, toast, redraw }
  useEffect(() => {
    const el = root.current
    if (!el) return
    const cur = () => live.current
    const copy = async (numbers: number[]) => {
      const urls = numbers.map((n) => cur().byNumber.get(n)?.url).filter(Boolean)
      if (urls.length === 0) return cur().toast('Nenhuma dessas PRs tem link.')
      try {
        await navigator.clipboard.writeText(urls.join('\n'))
        cur().toast(urls.length === 1 ? 'Link da PR copiado.' : `${urls.length} links copiados.`, 'ok')
      } catch (err) {
        cur().toast(`Copiar: ${(err as Error).message ?? err}`)
      }
    }
    // One click posts: the conversation is the member's (Configurações › PRs, or the old page's dialog).
    const publish = async (numbers: number[]) => {
      let posted = 0
      for (const n of numbers) {
        const p = cur().byNumber.get(n)
        if (!p) continue
        try {
          if ((await requestReviewOf(p.id)).posted) posted += 1
        } catch (err) {
          return cur().toast(`Publicar #${n}: ${(err as Error).message ?? err}`)
        }
      }
      cur().toast(
        posted === 0
          ? 'Já publicado para o último commit.'
          : posted === 1
            ? 'RFR publicado.'
            : `${posted} RFRs publicados.`,
        'ok',
      )
      void refreshPullRequests()
    }
    const merge = async (n: number) => {
      const p = cur().byNumber.get(n)
      if (!p?.headSha) return
      try {
        const result = await mergePullRequestOf(p.id, { method: cur().method, sha: p.headSha })
        cur().toast(result.merged ? `PR #${n} mergeada.` : 'O GitHub não mergeou.', result.merged ? 'ok' : '')
      } catch (err) {
        cur().toast(`Mergear: ${(err as Error).message ?? err}`)
      }
      void refreshPullRequests()
    }
    // "Solicitar correção" in one click (no cx-env confirmation): a round per PR, one toast with each outcome, as
    // cx-env's prsFixSummary.
    const fix = async (numbers: number[]) => {
      const parts: string[] = []
      let bad = false
      for (const n of numbers) {
        const p = cur().byNumber.get(n)
        if (p?.state !== 'open') continue
        const label = cur().rows?.find((r) => r.pr === n)?.tag || `#${n}`
        try {
          await startPullRequestRoundOf(p.id)
          parts.push(`${label}: rodada aberta`)
          selected.delete(n)
        } catch (err) {
          const e = err as Error & { code?: string }
          if (e.code === 'DR314') parts.push(`${label}: já tem alguém corrigindo`)
          else {
            bad = true
            parts.push(`${label}: ${e.message ?? e}`)
          }
        }
      }
      if (parts.length > 0) cur().toast(parts.join(' · '), bad ? '' : 'ok')
      void refreshPullRequests()
      cur().redraw()
    }
    const onClick = (e: MouseEvent) => {
      const t = e.target as Element
      const at = (sel: string) => t.closest<HTMLElement>(sel)
      const go = at('[data-go]')
      if (go) {
        location.hash = go.dataset.go ?? ''
        return
      }
      const trace = at('[data-dk-trace]')
      if (trace) {
        e.preventDefault()
        return showTagOnTrace(trace.dataset.dkTrace ?? '')
      }
      const fixOne = at('[data-prs-fix]')
      if (fixOne) return void fix([Number(fixOne.dataset.prsFix)])
      if (at('[data-prs-fix-sel]')) return void fix([...selected])
      const f = at('[data-prs-filter]')
      if (f) {
        filter = f.dataset.prsFilter ?? 'all'
        return cur().redraw()
      }
      if (at('[data-prs-refresh]')) return void refreshPullRequests()
      const slack = at('[data-prs-slack]')
      if (slack) return void publish([Number(slack.dataset.prsSlack)])
      const one = at('[data-prs-copy]')
      if (one) return void copy([Number(one.dataset.prsCopy)])
      if (at('[data-prs-copy-sel]')) return void copy([...selected])
      if (at('[data-prs-slack-sel]')) return void publish([...selected])
      if (at('[data-prs-clear]')) {
        selected.clear()
        return cur().redraw()
      }
      const m = at('[data-prs-merge]')
      if (m) return void merge(Number(m.dataset.prsMerge))
      const row = at('[data-prs-open]')
      if (row && !t.closest('a, button, label, input')) location.hash = `#prs/${row.dataset.prsOpen}`
    }
    const onInput = (e: Event) => {
      const t = e.target as HTMLInputElement
      if (t.matches('[data-prs-q]')) {
        query = t.value
        cur().redraw()
      }
    }
    const onChange = (e: Event) => {
      const t = e.target as HTMLInputElement
      const box = t.closest<HTMLInputElement>('[data-prs-sel]')
      if (box) {
        const n = Number(box.dataset.prsSel)
        if (box.checked) selected.add(n)
        else selected.delete(n)
        return cur().redraw()
      }
      const sec = t.closest<HTMLInputElement>('[data-prs-secsel]')
      if (sec) {
        const now = Date.now()
        const shown = prFilter(cur().rows ?? [], { term: query, filter, now }).rows
        // The section's rows, as prSections groups them (stalled ones sit in "action").
        const ids = shown.filter((x) => x.state === 'open' && sectionOf(x, now) === sec.dataset.prsSecsel)
        for (const x of ids) {
          if (sec.checked) selected.add(x.pr)
          else selected.delete(x.pr)
        }
        cur().redraw()
      }
    }
    el.addEventListener('click', onClick)
    el.addEventListener('input', onInput)
    el.addEventListener('change', onChange)
    return () => {
      el.removeEventListener('click', onClick)
      el.removeEventListener('input', onInput)
      el.removeEventListener('change', onChange)
    }
  }, [root])
}

/** TAGs whose pull request merged and none is open (cx-env `prsMergedTags`): their runs read as delivered. */
function mergedTags(rows: PrRow[] | null): Set<string> {
  const open = new Set((rows ?? []).filter((r) => r.state === 'open').map((r) => r.tag))
  return new Set(
    (rows ?? []).flatMap((r) => (r.state === 'merged' && r.tag !== null && !open.has(r.tag) ? [r.tag] : [])),
  )
}

const sectionOf = (x: PrRow, now: number) => {
  const g = prGroup(x, now)
  return g === 'stalled' ? 'action' : g
}

/** Ticks once a minute: the "há 5 min" words and the 30-minute "parada" rule move with the clock. */
function useMinute(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [])
  return now
}

/** The PRs screen: the list, or one PR (`#prs/<n>`) with its side cards in the right panel when wide. */
export function V1Prs({ prNumber, wide }: { prNumber: number | null; wide: boolean }): ReactElement {
  const { rows, error, byNumber } = usePrRows()
  const [, setTick] = useState(0)
  const now = useMinute()
  const root = useRef<HTMLDivElement>(null)
  usePrsEvents(root, byNumber, rows, () => setTick((t) => t + 1))
  const readAt = rows === null ? null : now
  const map = usePullRequestConflicts(null)
  const conflicts = useMemo(() => (map.data ? prConflictsOf(map.data) : null), [map.data])
  const p = prNumber === null ? null : (byNumber.get(prNumber) ?? null)
  const tag = p ? rowOf(p).tag : null
  const traces = useTraceTagRuns(tag ?? '')
  const target = useMemberPref<ReviewTarget | null>(REVIEW_PREF, null).value
  let markup: string
  if (prNumber === null) {
    markup = prsListHtml(
      { rows, error, query, filter, selected, readAt, conflicts, conflictError: map.error?.message ?? null },
      now,
    )
  } else {
    const why = p ? mergeWhy(p) : null
    const d = prsDetailHtml(
      p ? rowOf(p) : null,
      {
        loading: rows === null,
        error,
        merge: { ready: why === null, why },
        traces: tag ? (traces.data?.runs ?? null) : [],
        merged: mergedTags(rows),
        channel: target?.conversation ?? null,
        repos: new Set((rows ?? []).map((r) => r.repo)).size,
      },
      now,
    )
    markup = d.side === '' ? d.main : dkPage('pr-one', d.main, d.side, wide)
  }
  return <div ref={root}>{htmlOf(markup)}</div>
}

/** The right panel of an open PR (cx-env `detailAside`): its properties, links and Slack posts. */
export function usePrsPanel(prNumber: number | null): V1Panel | null {
  const { rows, byNumber } = usePrRows()
  const target = useMemberPref<ReviewTarget | null>(REVIEW_PREF, null).value
  const p = prNumber === null ? null : (byNumber.get(prNumber) ?? null)
  if (p === null) return null
  // The side cards read neither the merge box nor the TAG's runs.
  const d = prsDetailHtml(
    rowOf(p),
    {
      loading: false,
      error: null,
      merge: { ready: false, why: null },
      traces: [],
      merged: new Set(),
      channel: target?.conversation ?? null,
      repos: new Set((rows ?? []).map((r) => r.repo)).size,
    },
    Date.now(),
  )
  return {
    head: <V1PanelTitle kicker="Detalhes" title={d.title} />,
    body: htmlOf(dkSide('pr-one', d.side)),
  }
}
