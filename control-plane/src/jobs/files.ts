import { fail } from '../errors/error.ts'
import type { Trx } from '../planning/resolve.ts'

export type RunFileInput = { path: string; content_b64: string }

export const MAX_FILES = 50
// The executor refuses more than this in all (run_io.rs), so the Offer would only fail later and on the machine.
export const MAX_FILES_BYTES = 1 << 20

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const INVALID_NAME_CHARS = /[\\:<>"|?*]/
const hasControlChar = (name: string) => [...name].some((char) => char.charCodeAt(0) < 32 || char === '\u007f')
const RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM\d|LPT\d)$/i

/**
 * Why `path` cannot be a file of a run's `in/` directory, or null. Same rules as the executor's run_io.rs, so a run
 * the control plane accepts is not refused on the machine: `/`-separated plain names, nothing a Windows file name
 * cannot hold, no trailing dot or space, no device name.
 */
function pathIssue(path: string): string | null {
  if (path.length === 0 || path.length > 200) return 'must be 1 to 200 characters'
  for (const name of path.split('/')) {
    if (name === '' || name.replace(/[ .]+$/, '') !== name) return 'must be a plain relative path'
    if (INVALID_NAME_CHARS.test(name) || hasControlChar(name)) return 'has a character a file name cannot hold'
    if (RESERVED_NAME.test(name.split('.')[0])) return 'is a reserved device name'
  }
  return null
}

/** Checks the files a run starts with: DR101 at the first one wrong. Returns the decoded files. */
export function checkRunFiles(files: readonly RunFileInput[], path = '/files'): { path: string; content: Buffer }[] {
  if (files.length > MAX_FILES) fail('DR101', { path, reason: `at most ${MAX_FILES} files` })
  const seen = new Set<string>()
  let total = 0
  return files.map((file, index) => {
    const at = `${path}/${index}`
    const issue = pathIssue(file.path)
    if (issue) fail('DR101', { path: `${at}/path`, reason: issue })
    if (seen.has(file.path.toLowerCase())) fail('DR101', { path: `${at}/path`, reason: 'is listed twice' })
    seen.add(file.path.toLowerCase())
    if (!BASE64.test(file.content_b64)) fail('DR101', { path: `${at}/content_b64`, reason: 'is not base64' })
    const content = Buffer.from(file.content_b64, 'base64')
    total += content.length
    if (total > MAX_FILES_BYTES) fail('DR101', { path, reason: `files are over ${MAX_FILES_BYTES} bytes in all` })
    return { path: file.path, content }
  })
}

/** Stores the files of job `jobId`, already checked by checkRunFiles. */
export async function insertJobFiles(
  trx: Trx,
  tenantId: string,
  jobId: string,
  files: readonly { path: string; content: Buffer }[],
): Promise<void> {
  if (files.length === 0) return
  await trx
    .insertInto('job_files')
    .values(files.map((file) => ({ tenant_id: tenantId, job_id: jobId, path: file.path, content: file.content })))
    .execute()
}

/** The files of job `jobId` as an Offer carries them, by path. */
export async function loadJobFiles(trx: Trx, jobId: string): Promise<RunFileInput[]> {
  const rows = await trx
    .selectFrom('job_files')
    .select(['path', 'content'])
    .where('job_id', '=', jobId)
    .orderBy('path')
    .execute()
  return rows.map((row) => ({ path: row.path, content_b64: row.content.toString('base64') }))
}
