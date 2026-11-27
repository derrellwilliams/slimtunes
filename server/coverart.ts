import { readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Rules } from '../shared/types.ts'
import { ART_DIR } from './config.ts'
import { fetchWithTimeout, USER_AGENT } from './musicbrainz.ts'

const cachePath = (releaseId: string, size: Rules['art']['size']) => path.join(ART_DIR, `${releaseId}-${size}.jpg`)

/** True once we've asked the Cover Art Archive and it had nothing for this release. */
export async function coverKnownMissing(releaseId: string, size: Rules['art']['size']) {
  const st = await stat(`${cachePath(releaseId, size)}.missing`).catch(() => null)
  return !!st && Date.now() - st.mtimeMs < RECHECK_MISSING_MS
}
// Art gets added to the archive over time, so "no cover" is only trusted for a while.
const RECHECK_MISSING_MS = 30 * 24 * 3600 * 1000

/** Front cover from the Cover Art Archive (release, then release group). Cached on disk. */
export async function getCover(releaseId: string, releaseGroupId: string | null, size: Rules['art']['size']): Promise<Buffer | null> {
  const cached = cachePath(releaseId, size)
  const miss = `${cached}.missing`
  const hit = await readFile(cached).catch(() => null)
  if (hit) return hit
  if (await coverKnownMissing(releaseId, size)) return null
  const suffix = size === 'original' ? 'front' : `front-${size}`
  const urls = [`https://coverartarchive.org/release/${releaseId}/${suffix}`]
  if (releaseGroupId) urls.push(`https://coverartarchive.org/release-group/${releaseGroupId}/${suffix}`)
  for (const url of urls) {
    // Network errors and timeouts throw: the next run tries again instead of trusting "no cover" for a month.
    const res = await fetchWithTimeout(url, { headers: { 'User-Agent': USER_AGENT }, redirect: 'follow' })
    if (res.status === 404) continue
    if (!res.ok) throw new Error(`Cover Art Archive ${res.status}`)
    const type = res.headers.get('content-type') ?? ''
    if (!type.startsWith('image/')) continue
    const buf = Buffer.from(await res.arrayBuffer())
    await writeFile(cached, buf)
    return buf
  }
  // Only a real "not found" (404 everywhere) is remembered.
  await writeFile(miss, '')
  return null
}
