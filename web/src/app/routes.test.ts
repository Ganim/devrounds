import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  hrefOf,
  LINKED_FROM,
  matchRoute,
  ROUTES,
  type RouteName,
  SCREEN_TABS,
  V2_DEVROUNDS,
  V2_MORE,
  V2_PHONE_MORE,
  V2_PINNED,
  V2_SCREENS,
  V2_TABS,
  v2Redirect,
} from './routes.ts'
import { SETTINGS_SECTIONS } from './settings-sections.ts'

test('a hash resolves to its route, params and filters', () => {
  const run = matchRoute('#/runs/abc?state=failed')
  assert.equal(run.name, 'run')
  assert.deepEqual(run.params, { id: 'abc' })
  assert.equal(run.query.get('state'), 'failed')
  assert.equal(matchRoute('#/runs?state=failed').name, 'runs')
  // cx-env's V2 hashes (no slash) open the same screens; no hash is Terminais, the panel's home.
  assert.deepEqual(matchRoute('').screen, 'terminals')
  assert.equal(matchRoute('#metricas').name, 'metrics')
  assert.equal(matchRoute('#/').name, 'roadmap')
  assert.deepEqual(matchRoute('#/phase/P%205').params, { key: 'P 5' })
  // Older links keep working until the pages are ported.
  assert.deepEqual(matchRoute('#/run/abc').params, { id: 'abc' })
  assert.equal(matchRoute('#/nowhere').name, null)
  assert.equal(matchRoute('#/phase/%').name, null)
})

test('Configurações is a modal hash: a section, an item in it, and the old names', () => {
  assert.deepEqual(matchRoute('#configuracoes').settings, { section: null, item: null })
  assert.deepEqual(matchRoute('#configuracoes/segredos/a%2Fb').settings, { section: 'segredos', item: 'a/b' })
  assert.deepEqual(matchRoute('#settings/filas').settings, { section: 'filas', item: null })
  assert.deepEqual(matchRoute('#integrations').settings, { section: 'integracoes', item: null })
  assert.equal(matchRoute('#configuracoes/chamadas?tool=x').query.get('tool'), 'x')
})

test('Plano and Execução open a tab, and an item of it beside the list', () => {
  assert.deepEqual([matchRoute('#plano').name, matchRoute('#plano').params.tab], ['roadmap', 'fases'])
  const task = matchRoute('#plano/quadro/P5-T67')
  assert.deepEqual([task.screen, task.name, task.params.task], ['plano', 'task', 'P5-T67'])
  const gate = matchRoute('#execucao/gates/abc')
  assert.deepEqual([gate.screen, gate.name, gate.params.id], ['execucao', 'gate', 'abc'])
  assert.equal(matchRoute('#execucao/nada').params.tab, 'gates')
})

test('an old hash moves to its new home with its filters; a V2 hash stays', () => {
  assert.equal(v2Redirect(matchRoute('#/runs?state=failed')), '#trace?state=failed')
  assert.equal(v2Redirect(matchRoute('#/sessions')), '#terminals')
  assert.equal(v2Redirect(matchRoute('#/runs/abc')), null)
  assert.equal(v2Redirect(matchRoute('#/sessions/abc')), '#terminal/abc')
  assert.deepEqual(matchRoute('#terminal/abc').params, { id: 'abc' })
  assert.equal(v2Redirect(matchRoute('#/')), '#plano/fases')
  assert.equal(v2Redirect(matchRoute('#/board/P5-T1?phase=P5')), '#plano/quadro/P5-T1?phase=P5')
  assert.equal(v2Redirect(matchRoute('#/gates/g%2F1')), '#execucao/gates/g%2F1')
  assert.equal(v2Redirect(matchRoute('#/overview')), '#execucao/balanco')
  assert.equal(v2Redirect(matchRoute('#/vault/s1')), '#configuracoes/segredos/s1')
  assert.equal(v2Redirect(matchRoute('#/hub-calls?outcome=refused')), '#configuracoes/chamadas?outcome=refused')
  assert.equal(v2Redirect(matchRoute('#/notifications')), '#configuracoes/notificacoes')
  assert.equal(v2Redirect(matchRoute('#trace')), null)
  assert.equal(v2Redirect(matchRoute('#configuracoes/filas')), null)
  assert.equal(v2Redirect(matchRoute('#plano/quadro')), null)
  // Details whose lists moved to a V1 screen (P5-T59).
  assert.equal(v2Redirect(matchRoute('#/triggers/ci%20red')), '#gatilhos/ci%20red')
  assert.equal(v2Redirect(matchRoute('#/issues/linear%3AFLOWS-12')), '#linear/issue/FLOWS-12')
  assert.equal(matchRoute('#linear/issue/FLOWS-12').params.issue, 'FLOWS-12')
  assert.equal(v2Redirect(matchRoute('#/issues/github%3Ax')), '#linear')
  assert.equal(v2Redirect(matchRoute('#/machines')), '#system')
  assert.equal(v2Redirect(matchRoute('#/environments/m%3Ak')), '#worktrees')
})

test('every route has a home: the bar, the ⋯ menu, the Configurações modal or a link from a screen', () => {
  const menu = new Set([...V2_TABS.map((t) => t.id), ...V2_PINNED, ...V2_MORE.map((t) => t.id), ...V2_DEVROUNDS])
  const sections = new Set(SETTINGS_SECTIONS.map((s) => s.id))
  const placeholders = { id: 'abc', key: 'P5', task: 'P5-T1' }
  for (const name of Object.keys(ROUTES) as RouteName[]) {
    const hash = v2Redirect(matchRoute(hrefOf(name, placeholders))) ?? hrefOf(name, placeholders)
    const home = matchRoute(hash)
    if (home.settings) assert.ok(sections.has(home.settings.section as never), `${name}: no section ${hash}`)
    else if (home.screen) assert.ok(menu.has(home.screen), `${name}: ${home.screen} is in no menu`)
    else assert.ok(LINKED_FROM[name], `${name} (${hash}) has no home`)
  }
  // A page drawn alone is one no V2 screen draws: it never redirects.
  for (const name of Object.keys(LINKED_FROM) as RouteName[])
    assert.equal(v2Redirect(matchRoute(hrefOf(name, placeholders))), null, `${name} redirects but is in LINKED_FROM`)
  // Each own screen's tabs point at real routes.
  for (const tabs of Object.values(SCREEN_TABS)) for (const t of Object.values(tabs)) assert.ok(ROUTES[t.list])
})

test('the ⋯ menu stays short: at most 12 entries on a wide screen', () => {
  // The V2 screens, the DevRounds block, Configurações and Sair; the phone adds the tabs and apps that left the bar.
  const wide = V2_MORE.length + V2_DEVROUNDS.length + 2
  assert.ok(wide <= 12, `${wide} entries`)
  assert.ok(wide + V2_PHONE_MORE.length + V2_PINNED.length <= 16)
  assert.ok(V2_SCREENS.settings.hash === '#configuracoes')
})

test('hrefOf builds the hash matchRoute reads back', () => {
  const query = new URLSearchParams({ state: 'failed' })
  const href = hrefOf('run', { id: 'a/b' }, query)
  assert.equal(href, '#/runs/a%2Fb?state=failed')
  assert.deepEqual(matchRoute(href).params, { id: 'a/b' })
  assert.equal(hrefOf('runs'), '#/runs')
})
