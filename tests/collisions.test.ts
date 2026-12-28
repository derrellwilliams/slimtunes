import { mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { writeAudio } from '../scripts/fixture-audio.ts'
import { applyPlan, PreflightError } from '../server/applier.ts'
import { DEFAULT_RULES } from '../server/config.ts'
import { albumFiles, listAlbums, putAlbum } from '../server/db.ts'
import { align } from '../server/matcher.ts'
import { buildPlan, type ExecPlan } from '../server/planner.ts'
import { scanLibrary } from '../server/scanner.ts'
import { release, track } from './helpers.ts'

const noop = () => {}
const rules = { ...DEFAULT_RULES, art: { ...DEFAULT_RULES.art, embed: false, saveFile: false }, genres: { enabled: false, max: 0 } }

function tree(dir: string, base = dir): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? tree(path.join(dir, e.name), base) : [path.relative(base, path.join(dir, e.name))],
  )
}

describe('destination collisions', () => {
  // Mac mini report: Organize "stops about halfway". A dated download folder holds a second copy of an album
  // that's already organized; the copy is planned onto the organized file and moveFile refuses mid-run.
  it('a second copy of an already-organized album does not stop the run', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'slimtunes-collide-'))
    const rel = release([track(1, 1, 'Song', 100)])
    writeAudio(path.join(root, 'Daft Punk', 'Discovery (2001)', '01 - Song.mp3'), 100, { title: 'Song', artist: 'Daft Punk', album: 'Discovery', track: 1 })
    writeAudio(path.join(root, '11-27', 'discovery', '01 song.mp3'), 100, { title: 'song', artist: 'daft punk', album: 'discovery', track: 1 })
    await scanLibrary(root, noop)
    const albums = listAlbums(root)
    expect(albums).toHaveLength(2)
    for (const a of albums) putAlbum(root, { ...a, status: 'accepted', release: rel, chosen: rel, alignment: align(albumFiles(a.id), rel) })

    const plan = await buildPlan({ srcRoot: root, destRoot: root, rules, genres: async () => [] })
    const moves = plan.ops.filter((o) => o.kind === 'move')
    expect(moves.map((m) => m.to)).not.toContain(path.join(root, 'Daft Punk', 'Discovery (2001)', '01 - Song.mp3'))
    // Same release twice: the organized copy stays, the download goes to _duplicates (not "01 - Song (2).mp3").
    expect(plan.counts.duplicates).toBe(1)
    // Only the kept copy is tagged (it's in place but has no MusicBrainz IDs yet); the duplicate is left as it was.
    const kept = path.join(root, 'Daft Punk', 'Discovery (2001)', '01 - Song.mp3')
    expect(plan.ops.filter((o) => o.kind === 'tags').map((o) => o.kind === 'tags' && o.path)).toEqual([kept])
    await applyPlan(plan, rules, 'manual', noop)
    expect(tree(root).filter((p) => p.endsWith('.mp3')).sort()).toEqual(['Daft Punk/Discovery (2001)/01 - Song.mp3', '_duplicates/11-27/discovery/01 song.mp3'])
    expect((await buildPlan({ srcRoot: root, destRoot: root, rules, genres: async () => [] })).ops).toHaveLength(0)
  })

  it('leaves the second copy alone (untouched) when duplicates are set to "leave"', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'slimtunes-collide-leave-'))
    const leave = { ...rules, duplicates: 'leave' as const }
    const rel = release([track(1, 1, 'Song', 100)])
    writeAudio(path.join(root, 'Daft Punk', 'Discovery (2001)', '01 - Song.mp3'), 100, { title: 'Song', artist: 'Daft Punk', album: 'Discovery', track: 1 })
    writeAudio(path.join(root, '11-27', 'discovery', '01 song.mp3'), 100, { title: 'song', artist: 'daft punk', album: 'discovery', track: 1 })
    await scanLibrary(root, noop)
    for (const a of listAlbums(root)) putAlbum(root, { ...a, status: 'accepted', release: rel, chosen: rel, alignment: align(albumFiles(a.id), rel) })
    const plan = await buildPlan({ srcRoot: root, destRoot: root, rules: leave, genres: async () => [] })
    const kept = path.join(root, 'Daft Punk', 'Discovery (2001)', '01 - Song.mp3')
    expect(plan.ops.filter((o) => o.kind !== 'rmdir').map((o) => o.kind === 'tags' && o.path)).toEqual([kept])
  })

  it('two folders holding different discs of the same release merge into one album', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'slimtunes-discs-'))
    writeAudio(path.join(root, 'cd1', '1.mp3'), 100, { title: 'A', artist: 'Band', album: 'Double', track: 1, disc: 1 })
    writeAudio(path.join(root, 'cd2-download', '1.mp3'), 120, { title: 'B', artist: 'Band', album: 'Double (disc 2)', track: 1, disc: 2 })
    await scanLibrary(root, noop)
    expect(listAlbums(root)).toHaveLength(2)
    const rel = release([track(1, 1, 'A', 100, 'Band'), track(2, 1, 'B', 120, 'Band')], { artist: 'Band', title: 'Double' })
    for (const a of listAlbums(root)) putAlbum(root, { ...a, status: 'accepted', release: rel, chosen: rel, alignment: align(albumFiles(a.id), rel) })
    const plan = await buildPlan({ srcRoot: root, destRoot: root, rules, genres: async () => [] })
    expect(plan.counts.duplicates).toBe(0)
    await applyPlan(plan, rules, 'manual', noop)
    expect(tree(root).sort()).toEqual(['Band/Double (2001)/1-01 - A.mp3', 'Band/Double (2001)/2-01 - B.mp3'])
  })

  it('leaves a file of a pending album where it is and picks another name', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'slimtunes-collide-'))
    const squatter = path.join(root, 'Band', 'Record (2001)', '01 - A.mp3')
    writeAudio(squatter, 100, { title: 'Something else', artist: 'Other', album: 'Unrelated', track: 7 })
    writeAudio(path.join(root, 'raw', '1.mp3'), 100, { title: 'A', artist: 'Band', album: 'Record', track: 1 })
    await scanLibrary(root, noop)
    const rel = release([track(1, 1, 'A', 100, 'Band')], { artist: 'Band', title: 'Record' })
    const target = listAlbums(root).find((a) => a.title === 'Record')!
    putAlbum(root, { ...target, status: 'accepted', release: rel, chosen: rel, alignment: align(albumFiles(target.id), rel) })
    expect(listAlbums(root).find((a) => a.title === 'Unrelated')?.status).toBe('pending')

    const plan = await buildPlan({ srcRoot: root, destRoot: root, rules, genres: async () => [] })
    await applyPlan(plan, rules, 'manual', noop)
    expect(tree(root).sort()).toEqual(['Band/Record (2001)/01 - A (2).mp3', 'Band/Record (2001)/01 - A.mp3'])
    expect((await buildPlan({ srcRoot: root, destRoot: root, rules, genres: async () => [] })).ops).toHaveLength(0)
  })

  it('two files in one album swapping names never overwrite each other', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'slimtunes-swap-'))
    const dir = path.join(root, 'Band', 'Record (2001)')
    writeAudio(path.join(dir, '01 - A.mp3'), 100, { title: 'B', artist: 'Band', album: 'Record', track: 2 })
    writeAudio(path.join(dir, '02 - B.mp3'), 200, { title: 'A', artist: 'Band', album: 'Record', track: 1 })
    await scanLibrary(root, noop)
    const rel = release([track(1, 1, 'A', 200, 'Band'), track(1, 2, 'B', 100, 'Band')], { artist: 'Band', title: 'Record' })
    const accept = () => {
      const [a] = listAlbums(root)
      putAlbum(root, { ...a, status: 'accepted', release: rel, chosen: rel, alignment: align(albumFiles(a.id), rel) })
    }
    accept()
    const plan = await buildPlan({ srcRoot: root, destRoot: root, rules, genres: async () => [] })
    await applyPlan(plan, rules, 'manual', noop)
    expect(tree(root).filter((p) => p.endsWith('.mp3'))).toHaveLength(2)
    // The first file stepped aside to "(2)"; the next run finishes the swap, and then it's done.
    await scanLibrary(root, noop)
    accept()
    await applyPlan(await buildPlan({ srcRoot: root, destRoot: root, rules, genres: async () => [] }), rules, 'manual', noop)
    await scanLibrary(root, noop)
    accept()
    expect(tree(root).sort()).toEqual(['Band/Record (2001)/01 - A.mp3', 'Band/Record (2001)/02 - B.mp3'])
    expect((await buildPlan({ srcRoot: root, destRoot: root, rules, genres: async () => [] })).ops).toHaveLength(0)
  })

  // TAKEN.mp3 only collides with taken.mp3 on a case-insensitive disk (macOS, where the app runs).
  it.skipIf(process.platform !== 'darwin')('preflight refuses a plan that would overwrite a file, before touching anything', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'slimtunes-preflight-'))
    writeAudio(path.join(root, 'a', '1.mp3'), 100, { title: 'One' })
    writeAudio(path.join(root, 'b', '2.mp3'), 100, { title: 'Two' })
    writeAudio(path.join(root, 'taken.mp3'), 100, { title: 'Taken' })
    const before = tree(root).sort()
    const plan: ExecPlan = {
      createdAt: Date.now(),
      albums: [],
      counts: { moves: 2, tagWrites: 0, art: 0, rmdirs: 0, duplicates: 0, leftovers: 0 },
      tagValues: {},
      srcRoot: root,
      destRoot: root,
      ops: [
        { kind: 'move', from: path.join(root, 'a', '1.mp3'), to: path.join(root, 'fine.mp3'), albumId: 'x' },
        { kind: 'move', from: path.join(root, 'b', '2.mp3'), to: path.join(root, 'TAKEN.mp3'), albumId: 'x' },
      ],
    }
    await expect(applyPlan(plan, rules, 'manual', noop)).rejects.toThrow(PreflightError)
    expect(tree(root).sort()).toEqual(before)
  })
})
