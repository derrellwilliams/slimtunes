import { lstat, mkdir, readdir, rename, rmdir, rm, stat, writeFile } from 'node:fs/promises'
import { moveFile } from './move-file.ts'
import path from 'node:path'
import type { Rules, Run } from '../shared/types.ts'
import { type AlbumRow, db, getAlbum, putAlbum, tx } from './db.ts'
import { emit } from './events.ts'
import { getCover } from './coverart.ts'
import { isJunk } from './cleanup.ts'
import type { ExecPlan } from './planner.ts'
import { assertInsideAsync, isInside } from './safepath.ts'
import { inSpecialDir, readTrackRetry, regroup } from './scanner.ts'
import type { TagSnapshot } from './tagger.ts'
import { restoreTags, snapshotTags, writeTags } from './tags-async.ts'
import { errCode, limit } from './util.ts'


class Journal {
  private seq = 0
  private stmt = db.prepare('INSERT INTO journal (run_id, seq, op, a, b) VALUES (?, ?, ?, ?, ?)')
  readonly runId: number
  constructor(runId: number) {
    this.runId = runId
  }
  log(op: string, a: string, b: string | null = null) {
    const seq = this.seq++
    this.stmt.run(this.runId, seq, op, a, b)
    return seq
  }
  /** Forget an entry for a step that failed without changing anything. */
  drop(seq: number) {
    db.prepare('DELETE FROM journal WHERE run_id = ? AND seq = ?').run(this.runId, seq)
  }
}

const exists = (p: string) => lstat(p).then(() => true, () => false)

async function ensureDir(dir: string, root: string, j: Journal) {
  if (await exists(dir)) return
  await ensureDir(path.dirname(dir), root, j)
  await assertInsideAsync(root, dir)
  // Journal first: a crash right after mkdir must still leave a record undo can act on.
  j.log('mkdir', dir)
  await mkdir(dir).catch((e) => {
    if (errCode(e) !== 'EEXIST') throw e
  })
}

/** Remove `dir` and its parents (up to `stopAt`) while they contain nothing but OS junk. */
async function pruneEmpty(dir: string, stopAt: string, j: Journal) {
  for (let d = dir; isInside(stopAt, d) && path.resolve(d) !== path.resolve(stopAt); d = path.dirname(d)) {
    let entries: string[]
    try {
      entries = await readdir(d)
    } catch {
      return
    }
    if (entries.some((e) => !isJunk(e))) return
    for (const e of entries) await rm(path.join(d, e), { force: true })
    j.log('rmdir', d)
    await rmdir(d)
  }
}

/** Errors that mean the rest of the run can't succeed either: stop instead of piling up problems. */
async function isRunWide(e: unknown, roots: string[]) {
  const code = errCode(e)
  if (code === 'ENOSPC' || code === 'EROFS' || code === 'EDQUOT') return true
  if (e instanceof Error && /^Not enough free space/.test(e.message)) return true
  // A drive that went away mid-run: every later op would fail the same way.
  for (const r of roots) if (!(await stat(r).catch(() => null))) return true
  return false
}

const REASONS: Record<string, string> = {
  EACCES: 'permission denied (the file or folder is read-only, or locked)',
  EPERM: 'macOS didn’t allow the change (the file may be locked)',
  ENOSPC: 'the drive is full',
  EROFS: 'the drive is read-only',
  EIO: 'the drive couldn’t be read or written (it may be failing or was disconnected)',
  ENOENT: 'the file is no longer there',
  EMFILE: 'too many files were open at once',
  EBUSY: 'the file is in use by another app',
  ETIMEDOUT: 'the drive stopped responding',
}

/** Plain-English reason for a failed step. */
export function reason(e: unknown): string {
  const msg0 = e instanceof Error ? e.message : String(e)
  // Errors from the tag worker arrive as plain messages ("EACCES: permission denied, …").
  const code = errCode(e) ?? msg0.match(/^(E[A-Z]+):/)?.[1]
  if (code && REASONS[code]) return REASONS[code]
  const msg = e instanceof Error ? e.message : String(e)
  if (/unsupported|not supported|unknown (file )?format|corrupt|invalid|could not read|unable to|header not found|no (valid )?frames?/i.test(msg)) return `the file looks damaged or isn’t a format SlimTunes can tag (${msg})`
  return msg
}

/** Thrown when the plan would overwrite something. Raised before anything on disk changes. */
export class PreflightError extends Error {}

/**
 * Walk the moves in order against a simulated disk and refuse the whole plan if any of them would land on a file
 * that is still there at that point. moveFile would refuse too, but only after half the library had moved.
 */
async function preflight(plan: ExecPlan) {
  for (const r of new Set([plan.srcRoot, plan.destRoot]))
    if (!(await stat(r).catch(() => null))?.isDirectory()) throw new PreflightError('Library folder not found. Is the drive connected?')
  const moves = plan.ops.filter((op) => op.kind === 'move')
  await limit(8, moves, async (m) => {
    await assertInsideAsync(plan.srcRoot, m.from)
    await assertInsideAsync(plan.destRoot, m.to)
  })
  const targets = [...new Set(moves.map((m) => m.to))]
  const present = new Set<string>()
  await limit(8, targets, async (t) => {
    if (await lstat(t).catch(() => null)) present.add(t.toLowerCase())
  })
  const vacated = new Set<string>()
  const created = new Set<string>()
  const conflicts: string[] = []
  for (const m of moves) {
    const from = m.from.toLowerCase()
    const to = m.to.toLowerCase()
    if (from !== to && (created.has(to) || (present.has(to) && !vacated.has(to)))) conflicts.push(path.relative(plan.destRoot, m.to))
    vacated.add(from)
    created.delete(from)
    created.add(to)
    vacated.delete(to)
  }
  if (conflicts.length) {
    const list = conflicts.slice(0, 5).join(', ') + (conflicts.length > 5 ? `, and ${conflicts.length - 5} more` : '')
    throw new PreflightError(`Nothing was changed: ${conflicts.length} file(s) would land on a file that’s already there (${list}). Rescan and try again.`)
  }
}

export interface ApplyDeps {
  rename?: typeof rename
}

export async function applyPlan(plan: ExecPlan, rules: Rules, source: Run['source'], progress: (d: number, t: number, m?: string) => void, deps: ApplyDeps = {}) {
  const { srcRoot, destRoot } = plan
  progress(0, plan.ops.length, 'Checking the plan…')
  await preflight(plan)
  const runId = Number(
    db.prepare('INSERT INTO runs (created_at, root, status, albums, source) VALUES (?, ?, ?, ?, ?)').run(Date.now(), destRoot, 'applying', plan.albums.length, source)
      .lastInsertRowid,
  )
  const j = new Journal(runId)
  const albumIds = [...new Set(plan.albums.map((a) => a.albumId))]

  // Snapshot album rows first so undo can restore decisions exactly.
  for (const id of albumIds) {
    const row = getAlbum(id)
    const files = (db.prepare('SELECT path FROM tracks WHERE album_id = ?').all(id) as { path: string }[]).map((r) => r.path)
    if (row) j.log('album', id, JSON.stringify({ row, files, root: srcRoot }))
  }

  const covers = new Map<string, Buffer | null>()
  const coverFor = async (albumId: string) => {
    if (!covers.has(albumId)) {
      const a = getAlbum(albumId)
      covers.set(albumId, a?.release ? await getCover(a.release.id, a.release.releaseGroupId, rules.art.size).catch(() => null) : null)
    }
    return covers.get(albumId)!
  }

  const moved = new Map<string, string>() // from -> to
  const failed = new Set<string>() // sources whose move failed: skip the rest of their ops
  const roots = [...new Set([srcRoot, destRoot])]
  let done = 0
  let status: 'applied' | 'failed' = 'failed'
  try {
    for (const op of plan.ops) {
      progress(done++, plan.ops.length, op.kind === 'move' ? path.basename(op.to) : op.kind)
      const file = op.kind === 'move' ? op.from : op.kind === 'tags' ? op.path : op.kind === 'art' ? op.to : op.path
      if (failed.has(file)) continue
      const step = op.kind === 'tags' ? 'tag' : op.kind === 'move' ? 'move' : op.kind === 'art' ? 'save cover art for' : 'tidy up'
      try {
        if (op.kind === 'tags') {
          await assertInsideAsync(srcRoot, op.path)
          const values = plan.tagValues[op.path]
          if (!values) continue
          const snap = await snapshotTags(op.path)
          const seq = j.log('tags', op.path, JSON.stringify(snap))
          // Tag writes are atomic (temp copy + rename), so a failed one changed nothing and has nothing to undo.
          await writeTags(op.path, values, rules.art.embed ? await coverFor(op.albumId) : null).catch((e) => {
            j.drop(seq)
            throw e
          })
        } else if (op.kind === 'move') {
          await ensureDir(path.dirname(op.to), destRoot, j)
          // Journal first: if the process dies mid-move, undo still knows where the file may be.
          j.log('move', op.from, op.to)
          await moveFile(
            op.from,
            op.to,
            (copied, total) => progress(done, plan.ops.length, `Copying ${path.basename(op.to)}: ${(copied / 1e9).toFixed(1)} of ${(total / 1e9).toFixed(1)} GB`),
            deps.rename ? { rename: deps.rename } : undefined,
          )
          moved.set(op.from, op.to)
        } else if (op.kind === 'art') {
          if (!op.to || (await exists(op.to))) continue
          await assertInsideAsync(destRoot, op.to)
          const img = await coverFor(op.albumId)
          if (!img) continue
          await ensureDir(path.dirname(op.to), destRoot, j)
          await writeFile(op.to, img, { flag: 'wx' })
          // Logged after the write, unlike the others: undo deletes what 'create' names, so it must be ours.
          j.log('create', op.to)
        } else if (op.kind === 'rmdir') {
          await pruneEmpty(op.path, isInside(srcRoot, op.path) ? srcRoot : destRoot, j)
        }
      } catch (e) {
        const message = `Couldn’t ${step} ${path.basename(file)}: ${reason(e)}`
        if (await isRunWide(e, roots)) throw new Error(message, { cause: e })
        // One bad file shouldn't stop the run. A failed tag write still lets the file move; a failed move skips the rest.
        console.error(message, e)
        j.log('error', file, message)
        if (op.kind === 'move') failed.add(op.from)
      }
    }
    status = 'applied'
  } finally {
    try {
      await syncDb(plan, albumIds, moved)
    } catch (e) {
      console.error('Couldn’t update the library database after organizing:', e)
    }
    db.prepare('UPDATE runs SET status = ? WHERE id = ?').run(status, runId)
    emit({ type: 'albums' })
  }
  progress(plan.ops.length, plan.ops.length, 'Done')
  return runId
}

/** Point track rows at their new paths and mark albums applied. */
async function syncDb(plan: ExecPlan, albumIds: string[], moved: Map<string, string>) {
  const update = db.prepare('UPDATE tracks SET path = ?, root = ?, mtime = ?, size = ?, data = ? WHERE path = ?')
  const drop = db.prepare('DELETE FROM tracks WHERE path = ?')
  const movePath = db.prepare(
    "UPDATE tracks SET path = ?, root = ?, mtime = 0, data = json_set(data, '$.rel', ?, '$.path', ?), size = ? WHERE path = ?",
  )
  // Files moved into _duplicates/_leftovers leave the library, exactly as a rescan would see it (scans skip those folders).
  // Undo restores them from the journal's album snapshot.
  const parked = new Set([...moved].filter(([, to]) => inSpecialDir(plan.destRoot, to)).map(([from]) => from))
  const touched = new Set([...Object.keys(plan.tagValues), ...moved.keys()])
  const pending: { from: string; to: string }[] = []
  for (const from of touched) pending.push({ from, to: moved.get(from) ?? from })
  // Re-read outside the transaction (async, a few at a time so we stay under the open-file limit), then write in one go.
  const rows = await limit(8, pending, async ({ from, to }) => {
    if (parked.has(from)) return null
    const st = await stat(to).catch(() => null)
    if (!st) return null
    const t = await readTrackRetry(plan.destRoot, to, st.size).catch(() => null)
    // Couldn't read it back: keep the old tags but point at the new path, with mtime 0 so the next scan re-reads it.
    return { from, to, st, t, mtime: t ? st.mtimeMs : 0 }
  })
  tx(() => {
      for (const p of parked) drop.run(p)
      for (const r of rows) {
        if (!r) continue
        if (r.t) update.run(r.to, plan.destRoot, r.mtime, r.st.size, JSON.stringify(r.t), r.from)
        else movePath.run(r.to, plan.destRoot, path.relative(plan.destRoot, r.to), r.to, r.st.size, r.from)
      }
      const remaining = db.prepare('SELECT COUNT(*) AS n FROM tracks WHERE album_id = ?')
      const dropAlbum = db.prepare('DELETE FROM albums WHERE id = ?')
      for (const id of albumIds) {
        const a = getAlbum(id)
        if (!a) continue
        // A whole album moved to _duplicates is gone from the library now.
        if (!(remaining.get(id) as { n: number }).n) {
          dropAlbum.run(id)
          continue
        }
        const pa = plan.albums.find((p) => p.albumId === id)
        const next: AlbumRow = {
          ...a,
          status: a.status === 'duplicate' ? 'duplicate' : 'applied',
          folder: pa?.destFolder ?? a.folder,
          alignment: a.alignment?.filter((x) => !parked.has(x.filePath)).map((x) => ({ ...x, filePath: moved.get(x.filePath) ?? x.filePath })) ?? null,
          duplicateFiles: a.duplicateFiles.filter((p) => !parked.has(p)).map((p) => moved.get(p) ?? p),
          singles: Object.fromEntries(Object.entries(a.singles).map(([p, s]) => [moved.get(p) ?? p, s])),
        }
      putAlbum(plan.destRoot, next)
    }
  })
}

/** Runs left mid-way by a crash or restart can't still be running — mark them so they can be undone. */
/** Returns true when something was interrupted (the caller rescans so the library view matches the disk). */
export function recoverInterruptedRuns(): boolean {
  const n = db.prepare("UPDATE runs SET status = 'failed' WHERE status IN ('applying', 'undoing')").run().changes
  if (n) console.log(`  ${n} run(s) were interrupted last time — marked as stopped (still undoable). Rescanning…`)
  return n > 0
}

export function listRuns(): Run[] {
  const runs = db
    .prepare(
      `SELECT r.id, r.created_at AS createdAt, r.root, r.status, r.albums, r.source,
        (SELECT COUNT(*) FROM journal j WHERE j.run_id = r.id AND j.op IN ('move','tags','create')) AS ops
       FROM runs r ORDER BY r.id DESC LIMIT 100`,
    )
    .all() as unknown as Omit<Run, 'problems'>[]
  const errors = db.prepare("SELECT a AS path, b AS message FROM journal WHERE run_id = ? AND op = 'error' ORDER BY seq LIMIT 200")
  return runs.map((r) => ({ ...r, problems: errors.all(r.id) as unknown as Run['problems'] }))
}

export async function undoRun(runId: number, progress: (d: number, t: number, m?: string) => void) {
  const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as { status: string; root: string } | undefined
  if (!run) throw new Error('Run not found')
  if (run.status === 'undone') throw new Error('Already undone')
  const later = db.prepare("SELECT COUNT(*) AS n FROM runs WHERE id > ? AND status IN ('applied','failed')").get(runId) as { n: number }
  if (later.n) throw new Error('Undo newer runs first — they may have moved the same files.')
  db.prepare('UPDATE runs SET status = ? WHERE id = ?').run('undoing', runId)

  const entries = db.prepare('SELECT op, a, b FROM journal WHERE run_id = ? ORDER BY seq DESC').all(runId) as { op: string; a: string; b: string | null }[]
  const missing: string[] = []
  const restoredPaths = new Map<string, string>() // current -> original
  for (const [i, e] of entries.entries()) {
    progress(i, entries.length, e.op)
    try {
      if (e.op === 'move') {
        if (!(await exists(e.b!))) {
          // Journaled but never happened (the move failed, or the process stopped first): nothing to undo.
          if (await exists(e.a)) continue
          missing.push(e.b!)
          continue
        }
        await mkdir(path.dirname(e.a), { recursive: true })
        await moveFile(e.b!, e.a)
        restoredPaths.set(e.b!, e.a)
      } else if (e.op === 'tags') {
        if (await exists(e.a)) await restoreTags(e.a, JSON.parse(e.b!) as TagSnapshot)
      } else if (e.op === 'create') {
        await rm(e.a, { force: true })
      } else if (e.op === 'mkdir') {
        try {
          for (const f of await readdir(e.a)) if (isJunk(f)) await rm(path.join(e.a, f))
          await rmdir(e.a)
        } catch {
          /* not empty — the user put something there */
        }
      } else if (e.op === 'rmdir') {
        await mkdir(e.a, { recursive: true })
      }
    } catch (err) {
      missing.push(`${e.a}: ${err instanceof Error ? err.message : err}`)
    }
  }

  // Restore album rows and track rows.
  const albums = entries.filter((e) => e.op === 'album').map((e) => JSON.parse(e.b!) as { row: AlbumRow; files: string[]; root: string })
  const rows = await limit(
    8,
    albums.flatMap((a) => a.files.map((p) => ({ a, p }))),
    async ({ a, p }) => {
      const st = await stat(p).catch(() => null)
      if (!st) return null
      // If it can't be read back now, the row is left for the next scan (regroup then sees the file as new).
      const t = await readTrackRetry(a.root, p, st.size).catch(() => null)
      return t && { p, st, root: a.root, albumId: a.row.id, t }
    },
  )
  tx(() => {
    const del = db.prepare('DELETE FROM tracks WHERE path = ?')
    for (const cur of restoredPaths.keys()) del.run(cur)
    const ins = db.prepare(
      'INSERT INTO tracks (path, root, mtime, size, data, album_id) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET root=excluded.root, mtime=excluded.mtime, size=excluded.size, data=excluded.data, album_id=excluded.album_id',
    )
    for (const r of rows) if (r) ins.run(r.p, r.root, r.st.mtimeMs, r.st.size, JSON.stringify(r.t), r.albumId)
    for (const a of albums) putAlbum(a.root, a.row)
    db.prepare('UPDATE runs SET status = ? WHERE id = ?').run('undone', runId)
  })
  // Drop album rows that only existed for the organized copies (e.g. created by a rescan after apply).
  for (const root of new Set([run.root, ...albums.map((a) => a.root)])) regroup(root)
  emit({ type: 'albums' })
  return { missing }
}
