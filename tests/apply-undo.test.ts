import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parseFile } from 'music-metadata'
import { describe, expect, it } from 'vitest'
import { writeAudio } from '../scripts/fixture-audio.ts'
import { applyPlan, undoRun } from '../server/applier.ts'
import { DEFAULT_RULES } from '../server/config.ts'
import { albumFiles, getAlbum, listAlbums, putAlbum } from '../server/db.ts'
import { align } from '../server/matcher.ts'
import { buildPlan, settleOrganized } from '../server/planner.ts'
import { scanLibrary } from '../server/scanner.ts'
import { assertInside } from '../server/safepath.ts'
import { release, track } from './helpers.ts'

const noop = () => {}
const rules = { ...DEFAULT_RULES, art: { ...DEFAULT_RULES.art, embed: false, saveFile: false }, genres: { enabled: false, max: 0 } }

function tree(dir: string, base = dir): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? tree(path.join(dir, e.name), base) : [path.relative(base, path.join(dir, e.name))],
  )
}

describe('apply + undo', () => {
  it.each(['move-with-album', 'leftovers-folder'] as const)('moves shared extras once with %s and restores them on undo', async (leftovers) => {
    const root = mkdtempSync(path.join(tmpdir(), 'slimtunes-shared-'))
    const sharedRules = { ...rules, leftovers }
    for (const title of ['First', 'Second']) {
      writeAudio(path.join(root, `${title}.mp3`), 100, { title, artist: 'Band', album: title, track: 1 })
    }
    const cue = path.join(root, 'Black on Both Sides.cue')
    writeFileSync(cue, 'shared cue contents')
    const before = tree(root).sort()
    await scanLibrary(root, noop)
    const albums = listAlbums(root)
    expect(albums).toHaveLength(2)
    for (const [i, album] of albums.entries()) {
      const rel = release([track(1, 1, album.title, 100, 'Band')], {
        id: `${i + 5}5555555-5555-5555-5555-555555555555`, artist: 'Band', title: album.title,
      })
      putAlbum(root, { ...album, status: 'accepted', release: rel, chosen: rel, alignment: align(albumFiles(album.id), rel) })
    }
    const plan = await buildPlan({ srcRoot: root, destRoot: root, rules: sharedRules, genres: async () => [] })
    expect(plan.ops.filter((op) => op.kind === 'move' && op.from === cue)).toHaveLength(1)
    expect(plan.counts.leftovers).toBe(1)
    const runId = await applyPlan(plan, sharedRules, 'manual', noop)
    expect(readFileSync(path.join(root, '_leftovers', path.basename(cue)), 'utf8')).toBe('shared cue contents')
    const rerun = await buildPlan({ srcRoot: root, destRoot: root, rules: sharedRules, genres: async () => [] })
    expect(rerun.ops).toHaveLength(0)
    expect((await undoRun(runId, noop)).missing).toEqual([])
    expect(tree(root).sort()).toEqual(before)
    expect(readFileSync(cue, 'utf8')).toBe('shared cue contents')
  })

  it('moves a duplicate album to _duplicates once, and re-runs converge', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'slimtunes-dupe-'))
    writeAudio(path.join(root, 'Band', 'Album copy', '01 song.mp3'), 100, { title: 'Song', artist: 'Band', album: 'Album copy', track: 1 })
    writeAudio(path.join(root, 'Band', 'Album copy', '02 other.mp3'), 100, { title: 'Other', artist: 'Band', album: 'Album copy', track: 2 })
    const before = tree(root).sort()
    await scanLibrary(root, noop)
    const [album] = listAlbums(root)
    const rel = release([track(1, 1, 'Song', 100, 'Band'), track(1, 2, 'Other', 100, 'Band')])
    putAlbum(root, { ...album, status: 'duplicate', release: rel, chosen: rel, alignment: align(albumFiles(album.id), rel) })

    const runId = await applyPlan(await buildPlan({ srcRoot: root, destRoot: root, rules, genres: async () => [] }), rules, 'manual', noop)
    expect(tree(root).sort()).toEqual(['_duplicates/Band/Album copy/01 song.mp3', '_duplicates/Band/Album copy/02 other.mp3'])
    // Parked copies leave the library, as they would after a rescan, so nothing is waiting to organize.
    expect(listAlbums(root)).toHaveLength(0)
    const rerun = await buildPlan({ srcRoot: root, destRoot: root, rules, genres: async () => [] })
    expect(rerun.ops).toHaveLength(0)

    expect((await undoRun(runId, noop)).missing).toEqual([])
    expect(tree(root).sort()).toEqual(before)
    expect(getAlbum(album.id)?.status).toBe('duplicate')
  })

  it('marks matched albums that are already in place as organized', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'slimtunes-settle-'))
    writeAudio(path.join(root, 'raw', '01.mp3'), 100, { title: 'Song', artist: 'Band', album: 'Album', track: 1 })
    await scanLibrary(root, noop)
    const [album] = listAlbums(root)
    const rel = release([track(1, 1, 'Song', 100, 'Band')])
    putAlbum(root, { ...album, status: 'accepted', release: rel, chosen: rel, alignment: align(albumFiles(album.id), rel) })
    await applyPlan(await buildPlan({ srcRoot: root, destRoot: root, rules, genres: async () => [] }), rules, 'manual', noop)
    // A rescan that recreates the row (or a first scan of a sorted library) leaves it "matched" with nothing to do.
    const [done] = listAlbums(root)
    putAlbum(root, { ...done, status: 'matched' })
    const plan = await buildPlan({ srcRoot: root, destRoot: root, rules, genres: async () => [] })
    expect(plan.ops).toHaveLength(0)
    expect(settleOrganized(plan)).toBe(1)
    expect(listAlbums(root)[0].status).toBe('applied')
    expect(settleOrganized(plan)).toBe(0)
  })

  it('organizes files, writes tags, and undo restores everything exactly', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'slimtunes-lib-'))
    writeAudio(path.join(root, 'dp - disc', '01 one more time.mp3'), 320, { title: 'one more time', artist: 'daft punk', album: 'discovery', track: 1 })
    writeAudio(path.join(root, 'dp - disc', '02 aerodynamic.mp3'), 207, { title: 'aerodynamic', artist: 'daft punk', album: 'discovery', track: 2 })
    writeAudio(path.join(root, 'dp - disc', '01 one more time.wav'), 320, { title: 'one more time', artist: 'daft punk', album: 'discovery', track: 1 })
    writeFileSync(path.join(root, 'dp - disc', 'notes.cue'), 'cue')
    const before = tree(root).sort()
    const beforeBytes = readFileSync(path.join(root, 'dp - disc', '02 aerodynamic.mp3'))

    await scanLibrary(root, noop)
    const [album] = listAlbums(root)
    expect(album.title).toBe('discovery')

    // Pretend the matcher picked this release (no network in tests).
    const rel = release([track(1, 1, 'One More Time', 320), track(1, 2, 'Aerodynamic', 207)])
    const files = albumFiles(album.id)
    const mp3 = files.find((f) => f.path.endsWith('one more time.mp3'))!
    const kept = files.filter((f) => f !== mp3)
    putAlbum(root, { ...album, status: 'accepted', release: rel, chosen: rel, alignment: align(kept, rel), duplicateFiles: [mp3.path] })

    const plan = await buildPlan({ srcRoot: root, destRoot: root, rules, genres: async () => [] })
    expect(plan.counts.duplicates).toBe(1)
    const runId = await applyPlan(plan, rules, 'manual', noop)

    const after = tree(root).sort()
    expect(after).toEqual([
      'Daft Punk/Discovery (2001)/01 - One More Time.wav',
      'Daft Punk/Discovery (2001)/02 - Aerodynamic.mp3',
      'Daft Punk/Discovery (2001)/notes.cue',
      '_duplicates/dp - disc/01 one more time.mp3',
    ])
    const tagged = await parseFile(path.join(root, 'Daft Punk/Discovery (2001)/02 - Aerodynamic.mp3'))
    expect(tagged.common.title).toBe('Aerodynamic')
    expect(tagged.common.album).toBe('Discovery')
    expect(tagged.common.musicbrainz_albumid).toBe(rel.id)
    expect(getAlbum(album.id)?.status).toBe('applied')
    expect(existsSync(path.join(root, 'dp - disc'))).toBe(false)
    expect((await buildPlan({ srcRoot: root, destRoot: root, rules, genres: async () => [] })).ops).toHaveLength(0)

    const { missing } = await undoRun(runId, noop)
    expect(missing).toEqual([])
    expect(tree(root).sort()).toEqual(before)
    const restored = await parseFile(path.join(root, 'dp - disc', '02 aerodynamic.mp3'))
    expect(restored.common.title).toBe('aerodynamic')
    expect(restored.common.musicbrainz_albumid).toBeUndefined()
    expect(readFileSync(path.join(root, 'dp - disc', '02 aerodynamic.mp3')).length).toBeGreaterThan(beforeBytes.length * 0.9)
    expect(getAlbum(album.id)?.status).toBe('accepted')
  })
})

describe('undo on files that had no tags', () => {
  it('restores an untagged file byte-for-byte (no empty ID3 blocks left behind)', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'slimtunes-untagged-'))
    const file = path.join(root, 'unsorted', 'track01.mp3')
    writeAudio(file, 100)
    const bytes = readFileSync(file)
    await scanLibrary(root, noop)
    const [a] = listAlbums(root)
    const rel = release([track(1, 1, 'Found It', 100, 'Band')], { id: '77777777-7777-7777-7777-777777777777', artist: 'Band', title: 'Found' })
    putAlbum(root, { ...a, status: 'accepted', release: rel, chosen: rel, alignment: [{ filePath: file, trackId: rel.tracks[0].id, titleScore: 1, durationDiff: 0 }] })
    const runId = await applyPlan(await buildPlan({ srcRoot: root, destRoot: root, rules, genres: async () => [] }), rules, 'manual', noop)
    expect(existsSync(file)).toBe(false)
    expect((await undoRun(runId, noop)).missing).toEqual([])
    expect(readFileSync(file)).toEqual(bytes)
  })
})

describe('assertInside', () => {
  it('rejects paths that escape the library', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'slimtunes-safe-'))
    expect(() => assertInside(root, path.join(root, '..', 'etc'))).toThrow()
    expect(assertInside(root, path.join(root, 'a', 'b.mp3'))).toBe(path.join(root, 'a', 'b.mp3'))
  })
})

describe('rescan after apply, then undo', () => {
  it('keeps the organized status across a rescan and leaves no stale albums after undo', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'slimtunes-lib-'))
    writeAudio(path.join(root, 'x', '1.mp3'), 100, { title: 'A', artist: 'Band', album: 'Record', track: 1 })
    await scanLibrary(root, noop)
    const [album] = listAlbums(root)
    const rel = release([track(1, 1, 'A', 100, 'Band')], { id: '22222222-2222-2222-2222-222222222222', artist: 'Band', title: 'Record' })
    putAlbum(root, { ...album, status: 'accepted', release: rel, chosen: rel, alignment: align(albumFiles(album.id), rel) })
    const runId = await applyPlan(await buildPlan({ srcRoot: root, destRoot: root, rules, genres: async () => [] }), rules, 'manual', noop)

    await scanLibrary(root, noop) // MBIDs are now in the tags, so the album gets a new grouping key
    expect(listAlbums(root).map((a) => a.status)).toEqual(['applied'])

    await undoRun(runId, noop)
    const after = listAlbums(root)
    expect(after).toHaveLength(1)
    expect(after[0].status).toBe('accepted')
    expect(tree(root)).toEqual(['x/1.mp3'])
  })
})

describe('re-running on an organized library', () => {
  it('keeps cover.jpg in place, skips redundant tag writes, and sweeps empty folders', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'slimtunes-lib-'))
    const withArt = { ...rules, art: { ...rules.art, saveFile: true } }
    writeAudio(path.join(root, 'old', '1.mp3'), 100, { title: 'A', artist: 'Band', album: 'Record', track: 1 })
    await scanLibrary(root, noop)
    const rel = release([track(1, 1, 'A', 100, 'Band')], { id: '33333333-3333-3333-3333-333333333333', artist: 'Band', title: 'Record' })
    const accept = () => {
      const [a] = listAlbums(root)
      putAlbum(root, { ...a, status: 'accepted', release: rel, chosen: rel, alignment: align(albumFiles(a.id), rel) })
    }
    accept()
    await applyPlan(await buildPlan({ srcRoot: root, destRoot: root, rules: withArt, genres: async () => [] }), withArt, 'manual', noop)
    // No network in tests, so pretend the cover was saved, and leave an empty folder with macOS clutter behind.
    writeFileSync(path.join(root, 'Band/Record (2001)/cover.jpg'), 'img')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(path.join(root, 'stale'))
    writeFileSync(path.join(root, 'stale', '._junk'), '')

    await scanLibrary(root, noop)
    accept()
    const plan = await buildPlan({ srcRoot: root, destRoot: root, rules: withArt, genres: async () => [] })
    expect(plan.ops.filter((o) => o.kind === 'tags')).toHaveLength(0)
    expect(plan.counts.leftovers).toBe(0)
    expect(plan.albums).toHaveLength(0)
    // The empty folder is removed as a journaled step (so undo can bring it back), not silently during scan.
    expect(plan.counts.rmdirs).toBe(1)
    const runId = await applyPlan(plan, withArt, 'manual', noop)
    expect(existsSync(path.join(root, 'stale'))).toBe(false)
    await undoRun(runId, noop)
    expect(existsSync(path.join(root, 'stale'))).toBe(true)
  })
})

describe('single-file album rips', () => {
  it('files the one big file and its .cue in the album folder without retagging', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'slimtunes-lib-'))
    writeAudio(path.join(root, 'Glass - 1994 [FLAC]', 'whole album.mp3'), 300, { album: 'Music With Changing Parts', artist: 'Philip Glass' })
    writeFileSync(path.join(root, 'Glass - 1994 [FLAC]', 'whole album.cue'), 'cue')
    await scanLibrary(root, noop)
    const [a] = listAlbums(root)
    const rel = release([track(1, 1, 'Part 1', 100, 'Philip Glass'), track(1, 2, 'Part 2', 100, 'Philip Glass'), track(1, 3, 'Part 3', 100, 'Philip Glass')], {
      id: '44444444-4444-4444-4444-444444444444',
      artist: 'Philip Glass',
      title: 'Music With Changing Parts',
      date: '1994',
      originalDate: '1994',
    })
    putAlbum(root, { ...a, status: 'accepted', release: rel, chosen: rel, alignment: align(albumFiles(a.id), rel) })
    const plan = await buildPlan({ srcRoot: root, destRoot: root, rules, genres: async () => [] })
    expect(plan.ops.filter((o) => o.kind === 'tags')).toHaveLength(0)
    await applyPlan(plan, rules, 'manual', noop)
    expect(tree(root).sort()).toEqual(['Philip Glass/Music With Changing Parts (1994)/whole album.cue', 'Philip Glass/Music With Changing Parts (1994)/whole album.mp3'])
  })
})
