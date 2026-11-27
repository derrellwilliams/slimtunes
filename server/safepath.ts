import { realpathSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { HttpError } from './events.ts'

/** True when `p` is `root` or inside it (lexically, after resolving). */
export function isInside(root: string, p: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(p))
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel))
}

/** Throw unless `p` (and its real path, if it exists) is inside `root`. Guards against `..` and symlink escapes. */
export function assertInside(root: string, p: string): string {
  const abs = path.resolve(p)
  if (!isInside(root, abs)) throw new HttpError(400, `Path escapes the library: ${p}`)
  try {
    const real = realpathSync(abs)
    if (!isInside(realpathSync(root), real)) throw new HttpError(400, `Symlink escapes the library: ${p}`)
  } catch (e) {
    if (e instanceof HttpError) throw e
    // Doesn't exist yet (a destination) — check its nearest existing parent instead.
    const parent = path.dirname(abs)
    if (parent !== abs && parent !== path.resolve(root)) assertInside(root, parent)
  }
  return abs
}

/** assertInside without blocking the event loop (it resolves symlinks on disk, slow on USB drives). */
export async function assertInsideAsync(root: string, p: string): Promise<string> {
  const abs = path.resolve(p)
  if (!isInside(root, abs)) throw new HttpError(400, `Path escapes the library: ${p}`)
  const real = await realpath(abs).catch(() => null)
  if (real) {
    if (!isInside(await realpath(root), real)) throw new HttpError(400, `Symlink escapes the library: ${p}`)
    return abs
  }
  // Doesn't exist yet (a destination) — check its nearest existing parent instead.
  const parent = path.dirname(abs)
  if (parent !== abs && parent !== path.resolve(root)) await assertInsideAsync(root, parent)
  return abs
}

const SYSTEM_TREES = ['/System', '/Applications', '/Library', '/usr', '/bin', '/sbin', '/private', '/opt', '/cores']
// Under /private, but user scratch space rather than the system: fine for a (test) library.
const TEMP_TREES = ['/private/tmp', '/private/var/folders']

/**
 * Resolve a folder the user picked as their library, or say why it can't be one. SlimTunes moves files around
 * inside it, so system and app folders, the drive root, the home folder and /Users or /Volumes themselves are refused.
 */
export async function checkLibraryFolder(input: unknown, home = homedir()): Promise<{ path: string } | { error: string }> {
  if (typeof input !== 'string' || !input.trim()) return { error: 'Pick a folder' }
  const p = path.resolve(input)
  const real = await realpath(p).catch(() => null)
  if (!real || !(await stat(real).catch(() => null))?.isDirectory()) return { error: 'Not a folder' }
  const both = [p, real]
  if (both.some((x) => ['/', home, '/Users', '/Volumes'].includes(x))) return { error: 'Pick your music folder, not your whole drive or home folder' }
  const system = [...SYSTEM_TREES, path.join(home, 'Library')]
  const isSystem = (x: string) => system.some((t) => isInside(t, x)) && !TEMP_TREES.some((t) => isInside(t, x))
  if (both.some(isSystem)) return { error: 'That’s a system or app folder. Pick the folder your music is in.' }
  return { path: p }
}
