import { existsSync, mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { writeAudio } from '../scripts/fixture-audio.ts'
import { ART_DIR, DEFAULT_RULES } from '../server/config.ts'
import { getCover } from '../server/coverart.ts'
import { listAlbums } from '../server/db.ts'
import { startJob, startPipeline } from '../server/events.ts'
import { matchAll } from '../server/matcher.ts'
import { net } from '../server/musicbrainz.ts'
import { scanLibrary } from '../server/scanner.ts'

const noop = () => {}

describe('pipeline lock', () => {
  it('nothing else can start between pipeline steps, and every step still runs', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const ran: string[] = []
    const done = startPipeline('test', async (step) => {
      await step('scan', async () => void ran.push('scan'))
      await gate
      await step('match', async () => void ran.push('match'))
    })
    await new Promise((r) => setImmediate(r))
    expect(ran).toEqual(['scan'])
    expect(() => startJob('plan', async () => {})).toThrow(/Busy/)
    release()
    await done
    expect(ran).toEqual(['scan', 'match'])
    expect(() => startJob('plan', async () => {})).not.toThrow()
  })
})

describe('network timeouts', () => {
  const saved = { ...net }
  beforeEach(() => Object.assign(net, { timeoutMs: 50, backoffMs: 1, retries: 1, minIntervalMs: 0 }))
  afterEach(() => {
    Object.assign(net, saved)
    vi.unstubAllGlobals()
  })

  it('a hung MusicBrainz request times out and matching moves on to the next album', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      calls.push(url)
      return new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)))
    })
    const root = mkdtempSync(path.join(tmpdir(), 'slimtunes-hang-'))
    writeAudio(path.join(root, 'one', '1.mp3'), 100, { title: 'A', artist: 'Hang One', album: 'First', track: 1 })
    writeAudio(path.join(root, 'two', '1.mp3'), 100, { title: 'B', artist: 'Hang Two', album: 'Second', track: 1 })
    await scanLibrary(root, noop)
    await matchAll(root, DEFAULT_RULES, noop)
    const albums = listAlbums(root)
    expect(albums.map((a) => a.status)).toEqual(['unmatched', 'unmatched'])
    for (const a of albums) expect(a.issues.some((i) => /^Lookup failed: MusicBrainz didn’t respond \(timed out\)/.test(i.message))).toBe(true)
    expect(calls.length).toBe(4) // one retry per album
  })

  it('a Cover Art Archive outage is not remembered as "no cover"', async () => {
    const id = 'aaaaaaaa-0000-0000-0000-000000000503'
    vi.stubGlobal('fetch', async () => new Response(null, { status: 503 }))
    await expect(getCover(id, null, '500')).rejects.toThrow(/503/)
    expect(readdirSync(ART_DIR).filter((f) => f.startsWith(id))).toEqual([])

    vi.stubGlobal('fetch', async () => new Response(null, { status: 404 }))
    expect(await getCover(id, null, '500')).toBeNull()
    expect(existsSync(path.join(ART_DIR, `${id}-500.jpg.missing`))).toBe(true)
  })
})
