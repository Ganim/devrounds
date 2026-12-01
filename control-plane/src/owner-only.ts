import { execFile } from 'node:child_process'
import { chmod } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { promisify } from 'node:util'

const run = promisify(execFile)

const windowsUser = () => {
  const domain = process.env.USERDOMAIN
  return domain ? `${domain}\\${userInfo().username}` : userInfo().username
}

// For files holding secrets (passwords, API tokens). POSIX gets mode 600; on Windows mode bits do nothing, so icacls
// drops inherited entries and grants only the current user.
export async function restrictToOwner(path: string): Promise<void> {
  if (process.platform !== 'win32') return chmod(path, 0o600)
  await run('icacls', [path, '/inheritance:r', '/grant:r', `${windowsUser()}:F`])
}

// For a directory whose files are private (stored artifacts): POSIX gets mode 700; on Windows the one entry is
// inherited by every file and folder created inside (OI)(CI), so a new file needs no icacls call of its own.
export async function restrictDirToOwner(path: string): Promise<void> {
  if (process.platform !== 'win32') return chmod(path, 0o700)
  await run('icacls', [path, '/inheritance:r', '/grant:r', `${windowsUser()}:(OI)(CI)F`])
}
