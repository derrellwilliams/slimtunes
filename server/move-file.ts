import { randomBytes } from 'node:crypto'
import { constants, createReadStream, createWriteStream } from 'node:fs'
import { copyFile, lstat, link, rename, rm, stat, statfs, unlink } from 'node:fs/promises'
import path from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

async function exists(file: string) {
  try { await lstat(file); return true } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw e
  }
}

/** Async, exclusive publication of a verified cross-volume copy. */
export async function moveFile(from: string, to: string, onBytes?: (copied: number, total: number) => void, deps = { rename }) {
  const caseOnly = from.toLowerCase() === to.toLowerCase()
  if (!caseOnly && await exists(to)) throw new Error(`Destination already exists: ${to}`)
  try { await deps.rename(from, to); return } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e
  }
  const before = await stat(from)
  const space = await statfs(path.dirname(to), { bigint: true })
  if (space.bavail * space.bsize < BigInt(before.size) * 105n / 100n) throw new Error(`Not enough free space to copy ${path.basename(from)}`)
  const tmp = path.join(path.dirname(to), `.slimtunes-${randomBytes(6).toString('hex')}${path.extname(to)}`)
  let copied = 0
  let published = false
  try {
    await pipeline(createReadStream(from), new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        copied += chunk.length
        try { onBytes?.(copied, before.size); callback(null, chunk) } catch (e) { callback(e as Error) }
      },
    }), createWriteStream(tmp, { flags: 'wx', mode: before.mode }))
    const [after, output] = await Promise.all([stat(from), stat(tmp)])
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || output.size !== before.size) throw new Error(`Copy verification failed for ${from}`)
    // link publishes without overwriting a destination created during the copy.
    try { await link(tmp, to) } catch (e) {
      if (!['ENOTSUP', 'EOPNOTSUPP', 'EPERM'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e
      // FAT/exFAT cannot hard-link; Node's async exclusive copy supports them.
      const remaining = await statfs(path.dirname(to), { bigint: true })
      if (remaining.bavail * remaining.bsize < BigInt(before.size) * 105n / 100n) throw new Error(`Not enough free space to publish ${path.basename(from)}`)
      await copyFile(tmp, to, constants.COPYFILE_EXCL)
    }
    published = true
    await unlink(from)
  } catch (e) {
    if (published) await rm(to, { force: true })
    throw e
  } finally {
    await rm(tmp, { force: true })
  }
}
