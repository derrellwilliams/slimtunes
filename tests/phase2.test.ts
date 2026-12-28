import { execFileSync } from 'node:child_process'
import { closeSync, constants, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { writeAudio } from '../scripts/fixture-audio.ts'
import { applyPlan } from '../server/applier.ts'
import { DATA_DIR, DEFAULT_RULES, rulesProblem, save } from '../server/config.ts'
import { albumFiles, db, getAlbum, listAlbums, putAlbum, tx } from '../server/db.ts'
import { align, rememberDecision, undoDecisions } from '../server/matcher.ts'
import { buildPlan } from '../server/planner.ts'
import { checkLibraryFolder } from '../server/safepath.ts'
import { albumId, regroup, scanLibrary } from '../server/scanner.ts'
import { snapshotTags, tagTimeout } from '../server/tags-async.ts'
import { release, track } from './helpers.ts'

const noop = () => {}
const rules = { ...DEFAULT_RULES, art: { ...DEFAULT_RULES.art, embed: false, saveFile: false }, genres: { enabled: false, max: 0 } }
const plan = (root: string, r = rules) => buildPlan({ srcRoot: root, destRoot: root, rules: r, genres: async () => [] })

describe('regroup', () => {
  it('resets an album that lost a file to another album', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'slimtunes-shrink-'))
    writeAudio(path.join(root, 'x', '1.mp3'), 100, { title: 'A', artist: 'Band', album: 'Keep', track: 1 })
    writeAudio(path.join(root, 'x', '2.mp3'), 100, { title: 'B', artist: 'Band', album: 'Keep', track: 2 })
    await scanLibrary(root, noop)
    const [a] = listAlbums(root)
    const rel = release([track(1, 1, 'A', 100, 'Band'), track(1, 2, 'B', 100, 'Band')], { artist: 'Band', title: 'Keep' })
    putAlbum(root, { ...a, status: 'accepted', release: rel, chosen: rel, alignment: align(albumFiles(a.id), rel) })

    // File 1 now belongs to a different album: "Keep" shrank, so its match no longer describes its files.
    // (File 1 is grouped first, so "Other" claims it before "Keep" is checked: the case the old code got wrong.)
    writeAudio(path.join(root, 'x', '1.mp3'), 100, { title: 'A', artist: 'Band', album: 'Other', track: 1 })
    await scanLibrary(root, noop)
    expect(getAlbum(a.id)?.status).toBe('pending')
    expect(albumFiles(a.id)).toHaveLength(1)
  })

  it('regroups 20,000 tracks quickly', () => {
    const root = '/bench/regroup'
    tx(() => {
      const ins = db.prepare('INSERT OR REPLACE INTO tracks (path, root, mtime, size, data, album_id) VALUES (?, ?, 1, 1, ?, NULL)')
      for (let i = 0; i < 2000; i++)
        for (let t = 1; t <= 10; t++) {
          const p = `${root}/Album ${i}/${t}.mp3`
          ins.run(p, root, JSON.stringify({ path: p, rel: `Album ${i}/${t}.mp3`, format: 'mp3', tags: { title: `T${t}`, album: `Album ${i}`, track: t } }))
        }
    })
    const t0 = performance.now()
    regroup(root)
    const first = performance.now() - t0
    const t1 = performance.now()
    regroup(root) // nothing changed: should be cheaper still
    const second = performance.now() - t1
    expect(listAlbums(root)).toHaveLength(2000)
    expect(albumFiles(albumId(root, `t:album 7|Album 7`))).toHaveLength(10)
    expect(first).toBeLessThan(5000)
    expect(second).toBeLessThan(first)
  })
})

describe('singles', () => {
  it('converge: a re-plan after organizing shows 0 ops', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'slimtunes-singles-'))
    writeAudio(path.join(root, 'loose', 'song.mp3'), 100, { title: 'song', artist: 'someone' })
    await scanLibrary(root, noop)
    const [a] = listAlbums(root)
    const [f] = albumFiles(a.id)
    const single = { recordingId: 'rec-1', title: 'Song', artist: 'Someone', artistId: 'art-1', year: '2020' }
    putAlbum(root, { ...a, status: 'singles', singles: { [f.path]: single } })
    await applyPlan(await plan(root), rules, 'manual', noop)

    // A rescan recreating the row puts it back in "singles" with the organized path.
    const [done] = listAlbums(root)
    const [moved] = albumFiles(done.id)
    putAlbum(root, { ...done, status: 'singles', singles: { [moved.path]: single } })
    expect((await plan(root)).ops).toHaveLength(0)
  })
})

describe('undo a review decision', () => {
  it('restores the album exactly, and only in its own library while it is still decided', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'slimtunes-undo-'))
    for (const f of ['A', 'B', 'C', 'D']) writeAudio(path.join(root, f, 'one.mp3'), 100, { title: 'one', artist: 'Band', album: f })
    await scanLibrary(root, noop)
    const [a, b, c, d] = listAlbums(root).sort((x, y) => x.folder.localeCompare(y.folder))
    const rel = release([track(1, 1, 'one', 100)])
    const dupe = { kind: 'duplicate-album' as const, message: 'Also in your library' }

    // A: in review with a duplicate warning, then confirmed (which drops the warning).
    putAlbum(root, rememberDecision({ ...a, status: 'review', confidence: 0.95, release: rel, chosen: rel, issues: [dupe] }))
    putAlbum(root, { ...getAlbum(a.id)!, status: 'accepted', issues: [] })
    // B: never matched, then left as is from Library.
    putAlbum(root, { ...rememberDecision({ ...b, status: 'pending' }), status: 'leave' })
    // C: decided, then organized. D: decided, but in another library now.
    putAlbum(root, { ...rememberDecision({ ...c, status: 'review' }), status: 'applied' })
    putAlbum('/elsewhere', { ...rememberDecision({ ...d, status: 'review' }), status: 'skipped' })

    expect(undoDecisions(root, [a.id, b.id, c.id, d.id, 'missing'])).toBe(2)
    expect(getAlbum(a.id)).toMatchObject({ status: 'review', issues: [dupe], undo: null })
    expect(getAlbum(b.id)?.status).toBe('pending') // so matching still picks it up
    expect(getAlbum(c.id)?.status).toBe('applied')
    expect(getAlbum(d.id)?.status).toBe('skipped')
    expect(undoDecisions(root, [a.id])).toBe(0) // one undo per decision
  })
})

describe('shared-folder extras', () => {
  it('wait until every album in the folder is organized', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'slimtunes-shared-wait-'))
    writeAudio(path.join(root, 'First.mp3'), 100, { title: 'First', artist: 'Band', album: 'First', track: 1 })
    writeAudio(path.join(root, 'Second.mp3'), 100, { title: 'Second', artist: 'Band', album: 'Second', track: 1 })
    writeFileSync(path.join(root, 'shared.cue'), 'cue')
    await scanLibrary(root, noop)
    const accept = (title: string, id: string) => {
      const a = listAlbums(root).find((x) => x.title === title)!
      const rel = release([track(1, 1, title, 100, 'Band')], { id, artist: 'Band', title })
      putAlbum(root, { ...a, status: 'accepted', release: rel, chosen: rel, alignment: align(albumFiles(a.id), rel) })
    }
    accept('First', '61111111-1111-1111-1111-111111111111')
    const partial = await plan(root)
    expect(partial.counts.leftovers).toBe(0)
    accept('Second', '62222222-2222-2222-2222-222222222222')
    const full = await plan(root)
    expect(full.counts.leftovers).toBe(1)
  })
})

describe('API input checks', () => {
  it('rejects bad rules and accepts good ones', () => {
    expect(rulesProblem(DEFAULT_RULES)).toBeNull()
    expect(rulesProblem({ autoAcceptThreshold: 0.5 })).toBeNull()
    expect(rulesProblem({ release: { country: 'U' } })).toBeNull() // half-typed
    expect(rulesProblem({ autoAcceptThreshold: 2 })).toMatch(/0 to 1/)
    expect(rulesProblem({ genres: { max: 11 } })).toMatch(/0 to 10/)
    expect(rulesProblem({ genres: { max: 1.5 } })).toMatch(/whole number/)
    expect(rulesProblem({ fileTemplate: '  ' })).toMatch(/file name template can’t be empty/)
    expect(rulesProblem({ multiDisc: 'sideways' })).toMatch(/multiDisc/)
    expect(rulesProblem({ art: { fileName: '../cover.jpg' } })).toMatch(/plain file name/)
    expect(rulesProblem({ art: { size: 9000 } })).toMatch(/art.size/)
    expect(rulesProblem({ removeEmptyFolders: 'yes' })).toMatch(/true or false/)
    expect(rulesProblem([1])).toMatch(/object/)
    expect(rulesProblem(null)).toMatch(/object/)
  })

  it('refuses system and app folders as the library', async () => {
    const lib = mkdtempSync(path.join(tmpdir(), 'slimtunes-lib-ok-'))
    expect(await checkLibraryFolder(lib)).toEqual({ path: lib })
    for (const bad of ['/', homedir(), '/Users', '/Volumes', '/System/Library', '/Applications', '/Library', '/usr/local', '/private/etc', path.join(homedir(), 'Library')])
      expect(await checkLibraryFolder(bad), bad).toHaveProperty('error')
    if (process.platform === 'darwin') expect(await checkLibraryFolder('/etc')).toHaveProperty('error') // symlink into /private (macOS only)
    expect(await checkLibraryFolder(path.join(lib, 'missing'))).toEqual({ error: 'Not a folder' })
    expect(await checkLibraryFolder(42)).toHaveProperty('error')
  })
})

describe('config file', () => {
  it('saves atomically with mode 600', () => {
    save()
    const file = path.join(DATA_DIR, 'config.json')
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(existsSync(`${file}.tmp`)).toBe(false)
    expect(() => JSON.parse(readFileSync(file, 'utf8'))).not.toThrow()
  })

  it('keeps a copy of a corrupt config instead of silently replacing it', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'slimtunes-home-'))
    writeFileSync(path.join(home, 'config.json'), '{"token": "abc", "settings": {"libraryRoot": "/Music"')
    const config = path.resolve(import.meta.dirname, '../server/config.ts')
    execFileSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(config)})`], {
      env: { ...process.env, SLIMTUNES_HOME: home },
      stdio: 'pipe',
    })
    const broken = readdirSync(home).filter((n) => n.startsWith('config.json.broken-'))
    expect(broken).toHaveLength(1)
    expect(readFileSync(path.join(home, broken[0]), 'utf8')).toContain('"libraryRoot": "/Music"')
  })
})

describe('tag worker', () => {
  it('times out a stalled read instead of hanging, and recovers', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'slimtunes-stall-'))
    const fifo = path.join(dir, 'stuck.mp3')
    execFileSync('mkfifo', [fifo]) // opening a FIFO with no writer blocks, like a drive that stopped answering
    const saved = tagTimeout.ms
    tagTimeout.ms = 300
    try {
      await expect(snapshotTags(fifo)).rejects.toThrow(/ETIMEDOUT/)
    } finally {
      tagTimeout.ms = saved
      // Unblock the stuck worker thread so it can exit.
      closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK))
    }
    const ok = path.join(dir, 'ok.mp3')
    writeAudio(ok, 10, { title: 'Fine' })
    expect(await snapshotTags(ok)).toBeTruthy()
  })
})
