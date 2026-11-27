import { chmodSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { writeAudio } from '../scripts/fixture-audio.ts'
import { applyPlan, listRuns, undoRun } from '../server/applier.ts'
import { DEFAULT_RULES } from '../server/config.ts'
import { albumFiles, db, listAlbums, putAlbum } from '../server/db.ts'
import { align } from '../server/matcher.ts'
import { buildPlan } from '../server/planner.ts'
import { scanLibrary } from '../server/scanner.ts'
import { release, track } from './helpers.ts'

const noop = () => {}
const rules = { ...DEFAULT_RULES, art: { ...DEFAULT_RULES.art, embed: false, saveFile: false }, genres: { enabled: false, max: 0 } }

function tree(dir: string, base = dir): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? tree(path.join(dir, e.name), base) : [path.relative(base, path.join(dir, e.name))],
  )
}

/** Three-track album in `root/raw`, scanned and accepted; returns its plan. */
async function threeTracks(root: string) {
  const dir = path.join(root, 'raw')
  for (const [i, t] of ['A', 'B', 'C'].entries()) writeAudio(path.join(dir, `${i + 1}.mp3`), 100 + i * 50, { title: t, artist: 'Band', album: 'Record', track: i + 1 })
  await scanLibrary(root, noop)
  const a = listAlbums(root).find((x) => x.title === 'Record')!
  const rel = release([track(1, 1, 'A', 100, 'Band'), track(1, 2, 'B', 150, 'Band'), track(1, 3, 'C', 200, 'Band')], { artist: 'Band', title: 'Record' })
  putAlbum(root, { ...a, status: 'accepted', release: rel, chosen: rel, alignment: align(albumFiles(a.id), rel) })
  return buildPlan({ srcRoot: root, destRoot: root, rules, genres: async () => [] })
}

const runRow = (id: number) => listRuns().find((r) => r.id === id)!

describe('one bad file does not stop the run', () => {
  it('organizes the good files, records the corrupt one as a problem, and undo restores everything', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'slimtunes-corrupt-'))
    // Tags were read at scan time; the file gets damaged before Organize runs.
    const plan = await threeTracks(root)
    const victim = path.join(root, 'raw', '2.mp3')
    writeFileSync(victim, Buffer.alloc(10)) // not an MP3 any more: the tag write fails
    const before = tree(root).sort()
    const bytes = readFileSync(victim)

    const runId = await applyPlan(plan, rules, 'manual', noop)
    const run = runRow(runId)
    expect(run.status).toBe('applied')
    expect(run.problems).toHaveLength(1)
    expect(run.problems[0].message).toMatch(/^Couldn’t tag 2\.mp3: /)
    // The tag write failed, but the file still moved with its album.
    expect(tree(root).sort()).toEqual(['Band/Record (2001)/01 - A.mp3', 'Band/Record (2001)/02 - B.mp3', 'Band/Record (2001)/03 - C.mp3'])

    expect((await undoRun(runId, noop)).missing).toEqual([])
    expect(tree(root).sort()).toEqual(before)
    expect(readFileSync(victim)).toEqual(bytes)
  })

  it('skips files in a read-only folder and organizes the rest', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'slimtunes-readonly-'))
    writeAudio(path.join(root, 'locked', '1.mp3'), 100, { title: 'X', artist: 'Other', album: 'Stuck', track: 1 })
    await threeTracks(root)
    // Accept the locked album too, then lock its folder.
    const stuck = listAlbums(root).find((a) => a.title === 'Stuck')!
    const rel = release([track(1, 1, 'X', 100, 'Other')], { id: '99999999-9999-9999-9999-999999999999', artist: 'Other', title: 'Stuck' })
    putAlbum(root, { ...stuck, status: 'accepted', release: rel, chosen: rel, alignment: align(albumFiles(stuck.id), rel) })
    const plan = await buildPlan({ srcRoot: root, destRoot: root, rules, genres: async () => [] })
    chmodSync(path.join(root, 'locked'), 0o555)
    try {
      const runId = await applyPlan(plan, rules, 'manual', noop)
      const run = runRow(runId)
      expect(run.status).toBe('applied')
      expect(run.problems.length).toBeGreaterThan(0)
      expect(run.problems.every((p) => p.path === path.join(root, 'locked', '1.mp3'))).toBe(true)
      expect(run.problems.at(-1)!.message).toMatch(/^Couldn’t move 1\.mp3: permission denied/)
      expect(tree(root).sort()).toEqual(['Band/Record (2001)/01 - A.mp3', 'Band/Record (2001)/02 - B.mp3', 'Band/Record (2001)/03 - C.mp3', 'locked/1.mp3'])
      expect((await undoRun(runId, noop)).missing).toEqual([])
    } finally {
      chmodSync(path.join(root, 'locked'), 0o755)
    }
  })
})

describe('journal before each op', () => {
  it('a move that was journaled but never happened is skipped quietly on undo', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'slimtunes-journal-'))
    const plan = await threeTracks(root)
    const before = tree(root).sort()
    // The journal entry is written, then the rename dies (as if the process stopped mid-move).
    const flaky = (async (from: string, to: string) => {
      if (from.endsWith('2.mp3')) throw new Error('simulated crash mid-move')
      return rename(from, to)
    }) as typeof rename
    const runId = await applyPlan(plan, rules, 'manual', noop, { rename: flaky })
    expect(runRow(runId).problems).toHaveLength(1)
    const journaled = db.prepare("SELECT COUNT(*) AS n FROM journal WHERE run_id = ? AND op = 'move' AND a LIKE ?").get(runId, '%2.mp3') as { n: number }
    expect(journaled.n).toBe(1)

    expect((await undoRun(runId, noop)).missing).toEqual([])
    expect(tree(root).sort()).toEqual(before)
  })

  it('a run-wide error (disk full) stops the run, and undo still restores what moved', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'slimtunes-enospc-'))
    const plan = await threeTracks(root)
    const before = tree(root).sort()
    const full = (async (from: string, to: string) => {
      if (from.endsWith('2.mp3')) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
      return rename(from, to)
    }) as typeof rename
    await expect(applyPlan(plan, rules, 'manual', noop, { rename: full })).rejects.toThrow(/Couldn’t move 2\.mp3: the drive is full/)
    const run = listRuns()[0]
    expect(run.status).toBe('failed')
    expect(tree(root).sort()).not.toEqual(before)

    expect((await undoRun(run.id, noop)).missing).toEqual([])
    expect(tree(root).sort()).toEqual(before)
  })
})
