import { chmodSync, mkdtempSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { writeAudio } from '../scripts/fixture-audio.ts'
import { applyPlan, undoRun } from '../server/applier.ts'
import { DEFAULT_RULES } from '../server/config.ts'
import { albumFiles, db, getAlbum, listAlbums, putAlbum } from '../server/db.ts'
import { align } from '../server/matcher.ts'
import { buildPlan } from '../server/planner.ts'
import { scanLibrary } from '../server/scanner.ts'
import { release, track } from './helpers.ts'

// parseFile can be told to fail with EMFILE for some paths, or whenever too many reads are in flight (like a low ulimit).
const flaky = vi.hoisted(() => ({ paths: new Set<string>(), maxInFlight: Infinity, inFlight: 0, peak: 0 }))
vi.mock('music-metadata', async (importOriginal) => {
  const real = await importOriginal<typeof import('music-metadata')>()
  const emfile = () => Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' })
  return {
    ...real,
    parseFile: async (...args: Parameters<typeof real.parseFile>) => {
      if (flaky.paths.has(args[0])) throw emfile()
      flaky.inFlight++
      flaky.peak = Math.max(flaky.peak, flaky.inFlight)
      try {
        if (flaky.inFlight > flaky.maxInFlight) throw emfile()
        return await real.parseFile(...args)
      } finally {
        flaky.inFlight--
      }
    },
  }
})

afterEach(() => {
  flaky.paths.clear()
  flaky.maxInFlight = Infinity
  flaky.peak = 0
})

const noop = () => {}
const rules = { ...DEFAULT_RULES, art: { ...DEFAULT_RULES.art, embed: false, saveFile: false }, genres: { enabled: false, max: 0 } }
const row = (p: string) => db.prepare('SELECT mtime, data FROM tracks WHERE path = ?').get(p) as { mtime: number; data: string } | undefined

describe('read errors are not cached as "untagged"', () => {
  it('keeps the previous row on EMFILE and re-reads the file next scan', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'slimtunes-emfile-'))
    const file = path.join(root, 'a', '1.mp3')
    const fresh = path.join(root, 'a', '2.mp3')
    writeAudio(file, 100, { title: 'Song', artist: 'Band', album: 'Record', track: 1 })
    await scanLibrary(root, noop)
    const first = row(file)!
    expect(JSON.parse(first.data).tags.title).toBe('Song')

    // The file changes, and a new one appears, but reading both fails this time.
    utimesSync(file, new Date(), new Date(Date.now() + 5000))
    writeAudio(fresh, 100, { title: 'New', artist: 'Band', album: 'Record', track: 2 })
    flaky.paths.add(file).add(fresh)
    await scanLibrary(root, noop)
    expect(row(file)).toEqual(first)
    expect(row(fresh)).toBeUndefined()

    flaky.paths.clear()
    await scanLibrary(root, noop)
    expect(row(file)!.mtime).not.toBe(first.mtime)
    expect(JSON.parse(row(fresh)!.data).tags.title).toBe('New')
  })

  it('apply and undo of 600 files stay under the open-file limit and leave no empty-tag rows', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'slimtunes-many-'))
    const n = 600
    for (let i = 1; i <= n; i++) writeAudio(path.join(root, 'raw', `${i}.mp3`), 1, { title: `T${i}`, artist: 'Band', album: 'Big', track: i })
    await scanLibrary(root, noop)
    const [a] = listAlbums(root)
    const rel = release(Array.from({ length: n }, (_, i) => track(1, i + 1, `T${i + 1}`, 1, 'Band')), { artist: 'Band', title: 'Big' })
    putAlbum(root, { ...a, status: 'accepted', release: rel, chosen: rel, alignment: align(albumFiles(a.id), rel) })
    const plan = await buildPlan({ srcRoot: root, destRoot: root, rules, genres: async () => [] })

    flaky.maxInFlight = 16 // anything that reads every file at once blows through this
    const emptyRows = () =>
      (db.prepare("SELECT COUNT(*) AS n FROM tracks WHERE root = ? AND (json_extract(data, '$.tags.title') IS NULL OR mtime = 0)").get(root) as { n: number }).n
    const runId = await applyPlan(plan, rules, 'manual', noop)
    expect(emptyRows()).toBe(0)
    await undoRun(runId, noop)
    expect(emptyRows()).toBe(0)
    expect(flaky.peak).toBeLessThanOrEqual(16)
    expect(getAlbum(a.id)?.status).toBe('accepted')
  }, 120_000)
})

describe('a scan never wipes rows it could not see', () => {
  it('keeps tracks and decisions for a folder it cannot read', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'slimtunes-locked-'))
    writeAudio(path.join(root, 'open', '1.mp3'), 100, { title: 'A', artist: 'Band', album: 'Open', track: 1 })
    writeAudio(path.join(root, 'locked', '1.mp3'), 100, { title: 'B', artist: 'Band', album: 'Locked', track: 1 })
    await scanLibrary(root, noop)
    const locked = listAlbums(root).find((a) => a.title === 'Locked')!
    const rel = release([track(1, 1, 'B', 100, 'Band')], { artist: 'Band', title: 'Locked' })
    putAlbum(root, { ...locked, status: 'accepted', release: rel, chosen: rel, alignment: align(albumFiles(locked.id), rel) })

    chmodSync(path.join(root, 'locked'), 0o000)
    try {
      await scanLibrary(root, noop)
    } finally {
      chmodSync(path.join(root, 'locked'), 0o755)
    }
    expect(albumFiles(locked.id)).toHaveLength(1)
    expect(getAlbum(locked.id)?.status).toBe('accepted')
  })

  it('refuses to scan a missing library folder and keeps every row', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'slimtunes-unplugged-'))
    writeAudio(path.join(root, 'x', '1.mp3'), 100, { title: 'A', artist: 'Band', album: 'Gone', track: 1 })
    await scanLibrary(root, noop)
    const [a] = listAlbums(root)
    putAlbum(root, { ...a, status: 'leave' })
    rmSync(root, { recursive: true })
    await expect(scanLibrary(root, noop)).rejects.toThrow(/Is the drive connected/)
    expect(albumFiles(a.id)).toHaveLength(1)
    expect(getAlbum(a.id)?.status).toBe('leave')
  })
})
