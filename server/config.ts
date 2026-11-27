import { randomBytes } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { Rules, Settings } from '../shared/types.ts'
import { DATA_DIR } from './paths.ts'

export { ART_DIR, BLOB_DIR, DATA_DIR } from './paths.ts'
const CONFIG_PATH = path.join(DATA_DIR, 'config.json')

export const DEFAULT_RULES: Rules = {
  folderTemplate: '{albumartist}/{album} ({year})',
  fileTemplate: '{track:02} - {title}',
  compilationFolderTemplate: 'Various Artists/{album} ({year})',
  compilationFileTemplate: '{track:02} - {artist} - {title}',
  singlesTemplate: '{artist}/Singles/{title}',
  multiDisc: 'prefix',
  featuredArtists: 'title',
  release: { preferOriginalYear: true, country: '', format: 'any' },
  art: { embed: true, saveFile: true, fileName: 'cover.jpg', size: '1200' },
  leftovers: 'move-with-album',
  removeEmptyFolders: true,
  duplicates: 'move-to-duplicates',
  genres: { enabled: true, max: 3 },
  autoAcceptThreshold: 0.9,
}

interface ConfigFile {
  token: string
  settings: Settings
  rules: Rules
}

function load(): ConfigFile {
  const fallback: ConfigFile = {
    token: randomBytes(24).toString('base64url'),
    settings: { libraryRoot: null, acoustidKey: '' },
    rules: DEFAULT_RULES,
  }
  if (!existsSync(CONFIG_PATH)) return fallback
  try {
    const raw = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) as Partial<ConfigFile>
    if (!raw || typeof raw !== 'object') throw new Error('not an object')
    // Older configs carry an `inbox` setting (feature removed); drop it so it isn't saved back.
    const { inbox: _inbox, ...settings } = (raw.settings ?? {}) as Partial<Settings> & { inbox?: unknown }
    return {
      token: raw.token || fallback.token,
      settings: { ...fallback.settings, ...settings },
      rules: mergeRules(raw.rules),
    }
  } catch (e) {
    // Keep the broken file for the user (and us) to look at; starting over silently would also lose the token,
    // the library folder and every rule without a trace.
    const kept = `${CONFIG_PATH}.broken-${Date.now()}`
    try {
      copyFileSync(CONFIG_PATH, kept)
      chmodSync(kept, 0o600)
    } catch {
      /* best effort */
    }
    console.error(`config.json couldn't be read (${e instanceof Error ? e.message : e}). Saved a copy as ${kept} and started with defaults.`)
    return fallback
  }
}

export function mergeRules(r: Partial<Rules> | undefined): Rules {
  const d = DEFAULT_RULES
  return {
    ...d,
    ...r,
    release: { ...d.release, ...r?.release },
    art: { ...d.art, ...r?.art },
    genres: { ...d.genres, ...r?.genres },
  }
}

export const config = load()
save()

/** Write to a temp file and rename it over config.json, so a crash mid-write can't leave a half-written config. */
export function save() {
  const tmp = `${CONFIG_PATH}.tmp`
  writeFileSync(tmp, JSON.stringify(config, null, 2), { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, CONFIG_PATH)
}

const ENUMS = {
  multiDisc: ['subfolder', 'prefix'],
  featuredArtists: ['title', 'artist'],
  leftovers: ['move-with-album', 'leftovers-folder', 'leave'],
  duplicates: ['move-to-duplicates', 'leave'],
} as const
const TEMPLATE_NAMES = {
  folderTemplate: 'album folder',
  fileTemplate: 'file name',
  compilationFolderTemplate: 'compilation folder',
  compilationFileTemplate: 'compilation file name',
  singlesTemplate: 'singles',
} as const
const TEMPLATES = Object.keys(TEMPLATE_NAMES) as (keyof typeof TEMPLATE_NAMES)[]

/** Check a (partial) rules update from the API. Returns a plain-English problem, or null when it's fine to save. */
export function rulesProblem(input: unknown): string | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return 'Rules must be an object'
  const r = input as Record<string, unknown>
  const obj = (k: string) => r[k] === undefined || (typeof r[k] === 'object' && r[k] !== null && !Array.isArray(r[k]))
  const bool = (v: unknown) => v === undefined || typeof v === 'boolean'
  for (const k of TEMPLATES) if (r[k] !== undefined && (typeof r[k] !== 'string' || !(r[k] as string).trim())) return `The ${TEMPLATE_NAMES[k]} template can’t be empty`
  for (const [k, allowed] of Object.entries(ENUMS))
    if (r[k] !== undefined && !(allowed as readonly unknown[]).includes(r[k])) return `${k} must be one of: ${allowed.join(', ')}`
  if (!bool(r.removeEmptyFolders)) return 'removeEmptyFolders must be true or false'
  if (r.autoAcceptThreshold !== undefined && !(typeof r.autoAcceptThreshold === 'number' && r.autoAcceptThreshold >= 0 && r.autoAcceptThreshold <= 1))
    return 'autoAcceptThreshold must be a number from 0 to 1'
  if (!obj('release') || !obj('art') || !obj('genres')) return 'release, art and genres must be objects'
  const rel = (r.release ?? {}) as Record<string, unknown>
  if (!bool(rel.preferOriginalYear)) return 'release.preferOriginalYear must be true or false'
  if (rel.country !== undefined && !(typeof rel.country === 'string' && /^[A-Z]{0,2}$/.test(rel.country))) return 'The preferred country must be a two-letter code, like US or GB'
  if (rel.format !== undefined && !['any', 'digital', 'cd', 'vinyl'].includes(rel.format as string)) return 'release.format must be any, digital, cd or vinyl'
  const art = (r.art ?? {}) as Record<string, unknown>
  if (!bool(art.embed) || !bool(art.saveFile)) return 'art.embed and art.saveFile must be true or false'
  if (art.fileName !== undefined && !(typeof art.fileName === 'string' && /^[^/\\\0]+\.(jpe?g|png)$/i.test(art.fileName) && !art.fileName.startsWith('.')))
    return 'art.fileName must be a plain file name ending in .jpg or .png'
  if (art.size !== undefined && !['500', '1200', 'original'].includes(art.size as string)) return 'art.size must be 500, 1200 or original'
  const g = (r.genres ?? {}) as Record<string, unknown>
  if (!bool(g.enabled)) return 'genres.enabled must be true or false'
  if (g.max !== undefined && !(Number.isInteger(g.max) && (g.max as number) >= 0 && (g.max as number) <= 10)) return 'genres.max must be a whole number from 0 to 10'
  return null
}
