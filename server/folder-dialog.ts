import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)
let pending = false

/** Runs only after an authenticated, explicit user click. No shell or user-supplied script. */
export async function chooseFolder(): Promise<string | null> {
  if (process.platform !== 'darwin') throw new Error('The Mac folder picker is only available on macOS.')
  if (pending) throw new Error('A folder picker is already open on this Mac.')
  pending = true
  try {
    const { stdout } = await run('/usr/bin/osascript', ['-e', `
      activate
      try
        return POSIX path of (choose folder with prompt "Choose a folder for SlimTunes")
      on error number -128
        return ""
      end try
    `], { timeout: 300_000, maxBuffer: 64 * 1024 })
    return stdout.replace(/\r?\n$/, '') || null
  } catch {
    throw new Error('Could not open the Mac folder picker. Try again or browse folders below.')
  } finally {
    pending = false
  }
}
