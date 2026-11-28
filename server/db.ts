import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Alignment, AlbumStatus, AlbumSummary, Candidate, Issue, Release, ReleaseSummary, TrackFile } from '../shared/types.ts'
import { DATA_DIR } from './config.ts'

export const db = new DatabaseSync(process.env.SLIMTUNES_DB ?? path.join(DATA_DIR, 'library.db'))

db.exec(`
  PRAGMA busy_timeout = 5000;
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;

  CREATE TABLE IF NOT EXISTS tracks (
    path TEXT PRIMARY KEY,
    root TEXT NOT NULL,
    mtime REAL NOT NULL,
    size INTEGER NOT NULL,
    data TEXT NOT NULL,          -- TrackFile JSON
    album_id TEXT
  );
  CREATE INDEX IF NOT EXISTS tracks_root ON tracks(root);
  CREATE INDEX IF NOT EXISTS tracks_album ON tracks(album_id);

  CREATE TABLE IF NOT EXISTS albums (
    id TEXT PRIMARY KEY,
    root TEXT NOT NULL,
    data TEXT NOT NULL           -- AlbumRow JSON
  );
  CREATE INDEX IF NOT EXISTS albums_root ON albums(root);

  CREATE TABLE IF NOT EXISTS mb_cache (
    url TEXT PRIMARY KEY,
    body TEXT NOT NULL,
    fetched_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at INTEGER NOT NULL,
    root TEXT NOT NULL,
    status TEXT NOT NULL,
    albums INTEGER NOT NULL,
    source TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS journal (
    run_id INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    op TEXT NOT NULL,            -- album | move | tags | create | rmdir | mkdir | error (a = path, b = message; undo skips it)
    a TEXT,                      -- from / path
    b TEXT,                      -- to / snapshot JSON
    PRIMARY KEY (run_id, seq)
  );
`)

// Album list columns, kept in step with `data` by putAlbum so listing albums never parses full rows (added later: migrate).
{
  const cols = new Set((db.prepare('PRAGMA table_info(albums)').all() as { name: string }[]).map((c) => c.name))
  if (!cols.has('status')) db.exec('ALTER TABLE albums ADD COLUMN status TEXT')
  if (!cols.has('summary')) db.exec('ALTER TABLE albums ADD COLUMN summary TEXT')
  db.exec('CREATE INDEX IF NOT EXISTS albums_root_status ON albums(root, status)')
  db.exec(`UPDATE albums SET status = json_extract(data, '$.status'),
    summary = json_object('title', json_extract(data, '$.title'), 'artist', json_extract(data, '$.artist'),
      'folder', json_extract(data, '$.folder'), 'confidence', json_extract(data, '$.confidence'),
      'chosen', json(COALESCE(json_extract(data, '$.chosen'), 'null')), 'issues', json(COALESCE(json_extract(data, '$.issues'), '[]')))
    WHERE summary IS NULL`)
}

/** Persisted album state. Files live in `tracks` (joined on album_id). */
export interface AlbumRow {
  id: string
  title: string
  artist: string
  folder: string
  status: AlbumStatus
  confidence: number | null
  candidates: Candidate[]
  chosen: ReleaseSummary | null
  release: Release | null
  alignment: Alignment[] | null
  issues: Issue[]
  duplicateFiles: string[] // lower-quality copies of tracks that also exist in this album
  singles: Record<string, SingleMatch> // filePath -> recording, for status 'singles'
  /** The album as it was before its last Review decision, so Undo can put it back exactly. */
  undo?: DecisionSnapshot | null
}

export type DecisionSnapshot = Pick<AlbumRow, 'status' | 'issues' | 'chosen' | 'release' | 'alignment' | 'confidence'>

export interface SingleMatch {
  recordingId: string
  title: string
  artist: string
  artistId: string | null
  year: string | null
}

export function getAlbum(id: string): AlbumRow | null {
  const row = db.prepare('SELECT data FROM albums WHERE id = ?').get(id) as { data: string } | undefined
  return row ? (JSON.parse(row.data) as AlbumRow) : null
}

export function putAlbum(root: string, album: AlbumRow) {
  const { title, artist, folder, confidence, chosen, issues } = album
  db.prepare(
    'INSERT INTO albums (id, root, data, status, summary) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, root = excluded.root, status = excluded.status, summary = excluded.summary',
  ).run(album.id, root, JSON.stringify(album), album.status, JSON.stringify({ title, artist, folder, confidence, chosen, issues }))
}

/** Which library an album row belongs to. */
export function albumRoot(id: string): string | null {
  const row = db.prepare('SELECT root FROM albums WHERE id = ?').get(id) as { root: string } | undefined
  return row?.root ?? null
}

export function listAlbums(root: string): AlbumRow[] {
  return (db.prepare('SELECT data FROM albums WHERE root = ?').all(root) as { data: string }[]).map((r) => JSON.parse(r.data))
}

/**
 * What the album list needs, without parsing candidates and full releases out of every row. The UI refetches this
 * on every album event while matching, so on a big library (and a slow Intel CPU) it has to stay cheap.
 */
export function listSummaries(root: string, where = '', ...params: (string | number)[]): AlbumSummary[] {
  const rows = db
    .prepare(
      `SELECT a.id, a.status, a.summary, COALESCE(c.n, 0) AS fileCount
       FROM albums a LEFT JOIN (SELECT album_id, COUNT(*) AS n FROM tracks WHERE root = ? GROUP BY album_id) c ON c.album_id = a.id
       WHERE a.root = ? ${where}`,
    )
    .all(root, root, ...params) as { id: string; status: AlbumStatus; summary: string; fileCount: number }[]
  return rows.map((r) => {
    const s = JSON.parse(r.summary) as Pick<AlbumSummary, 'title' | 'artist' | 'folder' | 'confidence' | 'chosen' | 'issues'>
    return { id: r.id, title: s.title, artist: s.artist, folder: s.folder, fileCount: r.fileCount, status: r.status, confidence: s.confidence, chosen: s.chosen, issues: s.issues ?? [] }
  })
}

export function countByStatus(root: string): Partial<Record<AlbumStatus, number>> {
  const rows = db.prepare('SELECT status, COUNT(*) AS n FROM albums WHERE root = ? GROUP BY status').all(root) as { status: AlbumStatus; n: number }[]
  return Object.fromEntries(rows.map((r) => [r.status, r.n]))
}

export function albumFiles(id: string): TrackFile[] {
  return (db.prepare('SELECT data FROM tracks WHERE album_id = ? ORDER BY path').all(id) as { data: string }[]).map((r) =>
    JSON.parse(r.data),
  )
}

export function tx<T>(fn: () => T): T {
  db.exec('BEGIN')
  try {
    const out = fn()
    db.exec('COMMIT')
    return out
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}
