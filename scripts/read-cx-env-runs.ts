import { DatabaseSync } from 'node:sqlite'

// Prints cx-env's top-level pr-round and task-to-pr runs as JSON, for `devrounds-admin import cx-env`
// (control-plane/src/stats/import-cx-env.ts). node:sqlite only reads synchronously, so the read lives in this child
// process instead of control-plane/src (engine.no-sync). The file is opened read-only: cx-env is never written.
// Usage: node scripts/read-cx-env-runs.ts <cx-env.db>
const file = process.argv[2]
if (!file) {
  process.stderr.write('usage: node scripts/read-cx-env-runs.ts <cx-env.db>\n')
  process.exit(2)
}
const cx = new DatabaseSync(file, { readOnly: true })
try {
  const runs = cx
    .prepare(
      `SELECT id, flow, input, created_at FROM runs
       WHERE parent_run_id IS NULL AND flow IN ('pr-round', 'task-to-pr') ORDER BY id`,
    )
    .all()
  process.stdout.write(JSON.stringify(runs))
} finally {
  cx.close()
}
