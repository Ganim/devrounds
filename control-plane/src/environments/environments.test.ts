import assert from 'node:assert/strict'
import { test } from 'node:test'
import { withHealth } from './devlanes.ts'
import { environmentOffer, runEnvironment } from './index.ts'

const WITH = { provider: 'devlanes', mode: 'with' } as const
const command = { program: 'pnpm', args: ['test'] }

test('mode with wraps the command, mode status keeps it, and both send the probe', () => {
  const probe = { program: 'devrounds', args: ['environment', 'probe'] }
  assert.deepEqual(environmentOffer(WITH, command), {
    command: { program: 'devlanes', args: ['with', '--', 'pnpm', 'test'] },
    probe,
  })
  assert.deepEqual(environmentOffer({ ...WITH, mode: 'status' }, command), { command, probe })
  assert.deepEqual(environmentOffer(null, command), { command })
})

// The slot panel offers Reiniciar only on what this marks; a unit marked wrongly is a restart button on a working server.
test('the probe marks a serving unit that answers nothing or 5xx unhealthy, with the answer as its reason', async () => {
  const unit = (name: string, state: string, port?: number) => ({ name, state, ports: port ? { default: port } : {} })
  const status = {
    here: 'p@1',
    items: [
      { reference: 'p@1', units: [unit('web', 'ready', 1), unit('api', 'ready', 2), unit('db', 'stopped', 3)] },
      { reference: 'p@2', units: [unit('worker', 'running', 4), unit('job', 'ready')] },
    ],
  }
  const answers: Record<number, { ok: boolean; detail: string }> = {
    1: { ok: true, detail: 'HTTP 404' },
    2: { ok: false, detail: 'HTTP 503' },
    4: { ok: false, detail: 'timeout 2s' },
  }
  const asked: number[] = []
  const out = (await withHealth(status, async (port) => {
    asked.push(port)
    return answers[port] ?? { ok: true, detail: 'HTTP 200' }
  })) as typeof status
  assert.deepEqual(asked.sort(), [1, 2, 4])
  assert.deepEqual(
    out.items.flatMap((i) => i.units.map((u) => [u.name, u.state, (u as { reason?: string }).reason ?? null])),
    [
      ['web', 'ready', null],
      ['api', 'unhealthy', 'HTTP 503'],
      ['db', 'stopped', null],
      ['worker', 'unhealthy', 'timeout 2s'],
      ['job', 'ready', null],
    ],
  )
  assert.equal(status.items[0].units[1].state, 'ready')
})

test('a run without a lane says why: no reading, a failed probe, or a cwd outside any lane', () => {
  const none = { provider: 'devlanes', mode: 'with', lane: null }
  assert.deepEqual(runEnvironment(WITH, undefined), {
    ...none,
    probeExitCode: null,
    error: 'the executor read no environment (it predates feature environment)',
  })
  const failed = { output: null, exit_code: null, error: 'devlanes could not start: not found' }
  assert.deepEqual(runEnvironment(WITH, failed), { ...none, probeExitCode: null, error: failed.error })
  // As `devlanes status --json` prints it in a directory without devlanes.yaml.
  const outside = { items: [], here_error: { code: 'no_config', data: { path: 'C:\\work' }, exit_code: 3 } }
  assert.deepEqual(runEnvironment(WITH, { output: outside, exit_code: 0, error: null }), {
    ...none,
    probeExitCode: 0,
    error: 'no lane for this directory (no_config)',
  })
})
