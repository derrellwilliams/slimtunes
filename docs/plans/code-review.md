# SlimTunes code review and clean-up plan

Written 2026-11-27 from a full read of `server/`, `shared/`, the main `src/` pages and the tests, plus `npm audit` and `npm outdated`. Line numbers are from commit `497c348`. The implementer is a separate agent working in this repo.

## Ground rules for the implementer

- Read `CLAUDE.md` (repo) and `~/projects/CLAUDE.md` first. They're binding: no commits or pushes unless the user asks, run `git` as one bare command, never `pkill` the user's server, everything must work on the **2019 Intel Mac mini**, and keep the invariants (journaled ops, never block the event loop, re-runs converge, never apply a stale plan, never delete user files).
- **Scope is bugs, safety, speed and dependencies.** No new features, no design or layout changes, no Lidarr/Picard-style additions. If a fix seems to need a product decision, stop and ask (those are marked **ASK**).
- **Test first.** For each item: write a failing test in `tests/` (offline, isolated `SLIMTUNES_HOME`, fake matches with `putAlbum(...{ status: 'accepted', release, alignment: align(files, release) })`), confirm it fails, fix, then run the whole suite.
- After each phase, run `npm test`, `npm run typecheck` and `npm run lint`. Before `npm run build`, check `pgrep -fl "next dev|vite|npm run dev"`. Then stop and report to the user what changed and what's left.
- Keep diffs small and local. Don't reformat files you aren't fixing.
- Anything that touches the LaunchAgent, Node version, native deps or file limits: list exactly what the user must run or check **on the mini**.

Baseline at the time of writing: 34 tests pass, typecheck is clean, lint shows 3 warnings (2 in `src/pages/review.tsx`, 1 in `src/components/status-badge.tsx`).

---

## Phase 0: reproduce the Mac mini failure

The user reported that scans or organizes "stop about halfway" on the mini, in a library with folders like `11-27`. The hyphen isn't the cause. Nothing parses hyphens in folder names, and existing tests already use hyphenated folders.

**Confirmed cause (reproduced with a throwaway test):** a second copy of an album that's already organized. That fits a dated download folder like `11-27/` that holds a copy of something already filed.

```
Daft Punk/Discovery (2001)/01 - Song.mp3   ← already organized, so no move is planned for it
11-27/discovery/01 song.mp3                ← same release, accepted
plan:  11-27/discovery/01 song.mp3 -> Daft Punk/Discovery (2001)/01 - Song.mp3
apply: Error "Destination already exists: …/Daft Punk/Discovery (2001)/01 - Song.mp3"  (run stops mid-way)
```

This is item **1.1**. Other ways a run can stop halfway are 1.2, 1.4, 1.5 and 1.7.

To-do:
1. Add the repro as a test (see 1.1).
2. Ask the user for the mini's log right after a failure: `tail -80 ~/.slimtunes/server.log`, plus the exact error text, and say whether it happened during Rescan or Organize. Confirm which item it matches. Don't guess beyond that.
3. Extend `scripts/make-fixtures.ts` with a **messy-library** mode that the end-to-end checks and the perf checks in Phase 2 can reuse:
   - a hyphen/date folder holding a second copy of an organized album
   - two files whose destinations collide
   - a corrupt audio file (random bytes with an `.mp3` extension)
   - a case-only rename (`daft punk/` vs `Daft Punk/`)
   - a folder with no read permission
   - an option to generate 2,000 albums and 20,000 files

---

## Phase 1 (P0): data safety and runs that stop halfway

### 1.1 Destination collisions make Organize stop mid-run. **Confirmed.**
- **Where:** `server/planner.ts:111-131` (`Reserver`) and `:221-230` (`move`).
- **Problem:** if a file is already at its destination (`from === to`), `move()` returns before reserving that path, so a second file can claim it. `Reserver` also counts any path that holds a *tracked source* as free, on the assumption that the source will move away. That's wrong when the source:
  - stays put (it's already in place), or
  - belongs to an album that isn't in this plan (pending, review, leave, or excluded), or
  - moves *later* in op order than the file landing on it.
  
  `moveFile` correctly refuses to overwrite, so the run throws halfway.
- **Fix:**
  - Reserve the path whenever `from === to`.
  - Treat an existing on-disk path as occupied unless its occupant is already in `scheduledMoves`, meaning it's planned to move *earlier* in the op list. Otherwise pick `name (2).ext`.
  - Add a preflight at the start of `applyPlan`: walk the ops in order against a simulated set of occupied paths, and fail **before touching anything**, naming the conflicting files, if any `to` would be occupied.
- **Tests:**
  - the repro above: the plan gives `01 - Song (2).mp3`, or a duplicate move if the album is flagged duplicate, and apply succeeds
  - a destination occupied by a file of a *pending* album
  - two files in one album swapping names
  - preflight catches a hand-made bad plan without moving anything
  - re-runs converge (0 ops)
- **ASK:** when two accepted albums resolve to the same release, should the second go to `_duplicates/` automatically rather than getting `(2)` names? Implement the safe `(2)` behavior now and raise the question.

### 1.2 One bad file aborts the whole run
- **Where:** `server/applier.ts:80-115`.
- **Problem:** any throw stops the run. Examples:
  - taglib can't open a corrupt or unsupported file
  - `EACCES` on a read-only file
  - an `EIO` hiccup on USB
  
  Everything after that point is skipped, and the user only sees the raw error message.
- **Fix:**
  - **Per-file errors:** catch errors per op. On a `tags` or `art` failure, record it and carry on, including the move. On a `move` failure, record it and skip that file's remaining ops.
  - **Run-wide errors:** `ENOSPC`, a drive disconnect (root no longer exists) or a failed preflight still abort the run.
  - **Recording:** add a journal op `error` (a = path, b = message) and include `problems` in `listRuns()`/`Run` (in `shared/types.ts`). Undo ignores `error` entries.
  - **UI:** in `run-dialog.tsx` and History, show "Organized with N problems" with the file names and plain-English reasons. Map `EACCES`, `ENOSPC`, `EIO`, `ENOENT`, `EMFILE` and "unsupported format" to words.
  - Make every thrown message name the file and the step ("Couldn't tag 03 - X.mp3: …").
- **Tests:**
  - a corrupt `.mp3` among good files: the good files are organized, the run is `applied` with 1 problem, and undo restores everything
  - a read-only source file

### 1.3 The journal can miss an op that already happened
- **Where:** `server/applier.ts:90-104`. `move`, `mkdir` and `create` are logged *after* the filesystem change.
- **Problem:** a crash or LaunchAgent restart between the two leaves a moved file that undo doesn't know about.
- **Fix:**
  - Log the intent *before* the op.
  - In `undoRun`, a `move` whose `to` is missing and whose `from` exists means the move never happened. Skip it quietly and don't report it as missing.
  - Apply the same tolerance to `mkdir` and `create`.
- **Test:** inject a `rename` that throws after the journal write (`moveFile` already takes `deps`). Undo should report no missing files and the tree should be unchanged.

### 1.4 Failed reads get cached as "untagged" forever, and unlimited parallel reads can run out of file handles
- **Where:**
  - `server/scanner.ts:84-86`: `readTrack` swallows all errors.
  - `server/applier.ts:133-139` and `:230-238`: `Promise.all` over every touched file.
- **Problem:**
  - `syncDb` and `undoRun` re-read *every* file at once. A LaunchAgent's default soft limit is **256 open files**. Past that, `parseFile` fails with `EMFILE`, `readTrack` silently returns empty tags, and that is saved with the current mtime. The scan cache never re-reads it, because the mtime matches.
  - The result: tags look wrong, the next preview wants to rewrite them, and re-runs don't converge.
  - Any transient `EIO`/`EBUSY`/`ETIMEDOUT` on USB does the same.
- **Fix:**
  - Make `readTrack` distinguish "unreadable tags" (a parse error on a file that was opened fine) from I/O errors.
  - On an I/O error, **don't write the row**. Keep the previous row, or skip the file this scan and retry it next time.
  - Add a tiny `limit(n)` helper (no dependency) in `server/util.ts`. Use `n = 8` in `syncDb`, `undoRun` and anywhere else that maps over files.
  - Add `SoftResourceLimits → NumberOfFiles 4096` to the plist in `scripts/service.ts`.
- **Mini note:** the user must run `npm run service -- install` again on the mini to pick up the new plist.
- **Tests:**
  - stub `parseFile` to throw `EMFILE` on one file: its row isn't overwritten, and the next scan re-reads it
  - apply 600 files with a fake `ulimit`-style failure injected: no empty-tag rows

### 1.5 A scan with a missing drive or unreadable folder wipes the user's decisions
- **Where:**
  - `server/scanner.ts:30-46`: `walk` swallows `readdir` errors.
  - `server/scanner.ts:159-163`: deletes rows that weren't seen.
- **Problem:**
  - If the USB drive is unplugged, asleep or flaky, or a subfolder isn't readable, its files aren't "seen". Their track rows are deleted, `regroup` drops their albums, and every review decision and accepted match for them is lost.
  - Rescan with the drive unplugged empties the whole library.
- **Fix:**
  - `scanLibrary` throws a plain error if the root doesn't exist or isn't a directory: "Library folder not found. Is the drive connected?"
  - `walk` returns the folders it failed to read. Tracks under those folders are kept, not deleted.
  - If the walk finds 0 files but the DB has more than 0 for this root, refuse and explain instead of wiping.
  - `removeStaleTemp` failures (`EPERM` on read-only drives) must not abort the walk.
- **Tests:**
  - a `chmod 000` subfolder keeps its tracks and the album's `accepted` status
  - a missing root throws and keeps every row

### 1.6 Other jobs can sneak in between pipeline steps
- **Where:** `server/index.ts:91-99`, `server/events.ts`.
- **Problem:** `startPipeline` runs scan, match and plan as separate `runJob`s. In the gap after scan, the Organize page (or any request) can start `plan`. The pipeline's `runJob('match')` then throws 409, and `.catch(() => {})` swallows it. Matching silently never happens, and albums sit at "pending" until the next rescan.
- **Fix:**
  - Add a pipeline lock in `events.ts`: either `runSteps([{kind, fn}…])`, which keeps `current.status === 'running'` across steps and emits each step's `kind`, or a `reserved` flag that `startJob` honors.
  - Log pipeline errors to the server log instead of dropping them.
- **Test:** start the pipeline, call `startJob('plan')` right after the scan step resolves. It gets a 409, and the match step still runs.

### 1.7 Network calls have no timeout, so one stalled request hangs matching
- **Where:**
  - `server/musicbrainz.ts:28-39`: the serial throttle chain
  - `server/coverart.ts:30-39`
  - `server/acoustid.ts:44`
- **Problem:**
  - A `fetch` that never resolves blocks the MusicBrainz chain forever. Match stalls "halfway" and every later lookup waits too.
  - Network errors (`fetch failed`) aren't retried.
  - `coverart.ts` writes the 30-day `.missing` marker on **any** non-OK response. The Cover Art Archive often returns 5xx, so an outage means no art for a month.
- **Fix:**
  - Use `AbortSignal.timeout(20_000)` on every fetch.
  - Retry network errors, 429 and 503 with backoff (max 4).
  - Write `.missing` only on 404. Throw on 5xx or network errors so the next run tries again.
  - Guard against a missing `releases` or `recordings` array in the response.
- **Tests:** mock `fetch` with `vi.stubGlobal`:
  - a hang turns into a timeout error, and matching moves on to the next album, which is marked "Lookup failed"
  - a 503 from the Cover Art Archive writes no `.missing` file

### 1.8 Review: a failed comparison refetches in a loop
- **Where:** `src/pages/review.tsx:221-228`.
- **Problem:** the effect depends on `loading`. When `/compare` fails, `loading` goes back to false and `view` is still null, so it fires again. That makes an endless request loop with a toast every second (1 req/s throttle) while MusicBrainz is unreachable.
- **Fix:** remember failed `selId`s in a ref or state. Don't auto-retry them, and offer a "Try again" button inside the existing error area. This is the only UI change allowed here, and it should match existing styles.
- This also fixes the `set-state-in-effect` lint warning on that line, if it's restructured as an event-driven fetch.

---

## Phase 2 (P1): correctness, convergence and Intel/USB performance

### 2.1 Sync file I/O on the event loop (breaks a CLAUDE.md invariant)
Convert these to `fs/promises`:
- `planner.ts`:
  - `Reserver` `existsSync` (once per destination). Make `reserve` async, or prefetch each destination folder once with `readdir` and cache the names, lowercased.
  - `leftoversFor` `readdirSync`
  - `isSingleFileRip` `readdirSync`. It's also called from `matcher.ts:174`, so it has to be async there too.
  - `existsSync(coverPath)`
- `applier.ts`: the `existsSync`/`statSync` calls in `syncDb` and `undoRun`
- `index.ts`:
  - `/fs`: `readdirSync`, `listDrives` `statSync`
  - `/library`: `existsSync`/`statSync`
- `coverart.ts`: sync reads and writes. It's local disk, so this is low priority, but do it while there.

Tests: the existing planner, apply and undo tests must still pass unchanged.

### 2.2 Every UI event re-parses every album's full JSON
- **Where:** `index.ts:74-88` (`publicState`), `:258` (`/albums`), `db.ts:94` (`listAlbums`).
- **Problem:**
  - During matching, every `album` event makes the UI refetch `/state` and `/albums`. Each one `JSON.parse`s every album row, including candidates and full releases.
  - With thousands of albums on the Intel mini, that's seconds of blocked event loop per event, and the server "looks dead".
  - `summary()` also runs a `COUNT` per album.
- **Fix:**
  - Add `listSummaries(root)` using `json_extract` for status, title, artist, folder, confidence and issues, `chosen` (just the id fields the UI needs), and a single `GROUP BY album_id` file count.
  - Use it for `/albums`, `publicState` and `/rules/preview`.
  - Count `byStatus` in SQL.
  - Keep `listAlbums` for the planner and matcher.
- **Measure** with the 2,000-album fixture from Phase 0. Report `/state` and `/albums` timings before and after in the phase summary.

### 2.3 `regroup` is quadratic and checks ownership against live rows
- **Where:** `scanner.ts:168-232`.
- **Problems:**
  - `groups.set(k, [...arr, t])` copies the array on every push.
  - `files.every(f => prevFiles.includes(...))` is O(n²).
  - `prevFiles` is queried *after* earlier groups have already reassigned `album_id`, so "same files" can be true for an album that lost files.
- **Fix:**
  - Build the groups with `push`.
  - Compare against the `prevOwner` snapshot using Sets, not the live table.
- **Tests:**
  - moving one file out of an album into another resets the shrunken album's decision. **ASK** if unsure: keeping decisions when files are only removed may be intended.
  - a timing check on 20,000 tracks

### 2.4 Apply's error path can leave a run stuck at "applying"
- **Where:** `applier.ts:111-114`.
- **Problem:** if `syncDb` throws inside the `catch`, the run status is never set to `failed`.
- **Fix:** wrap it, and always set the status in `finally`.

### 2.5 Singles always plan a tag write
- **Where:** `planner.ts:299-309`.
- **Problem:** the `tags` op is pushed even when `changes()` is empty, and `tagChanges++` is unconditional.
- **Fix:** apply the same up-to-date check the album branch uses.
- **Test:** singles: apply, then set the status back to `singles` (simulating a rescan that recreates the row) and plan again. Expect 0 ops.

### 2.6 API guards
- `/albums/:id/editions` (`index.ts:320`) skips `albumHome()`. Use it.
- `/runs/:id/undo`: reject ids that aren't numbers, and runs whose `root` isn't the current library. 404 for unknown runs, instead of a job error.
- `/library`:
  - 409 while a job is running
  - refuse system and app folders: `/System`, `/Applications`, `/Library`, `/usr`, `/private`, `~/Library`, `/Volumes` itself, `/Users`
  - **ASK** whether to also warn when the chosen folder contains a `.git` folder or an app bundle
- `/rules` PUT: validate types and ranges (`autoAcceptThreshold` between 0 and 1, `genres.max` from 0 to 10, templates are non-empty strings, enums are in range). Return 400 on bad input rather than saving it.

### 2.7 Config writes aren't atomic
- **Where:** `config.ts:68-71` and `:49-51`.
- **Problem:** a crash mid-write leaves a corrupt `config.json`. On the next start, `load()` silently falls back to defaults, which means a **new token, no library folder and default rules**.
- **Fix:**
  - Write to `config.json.tmp` (mode 600), then rename it over `config.json`.
  - If parsing fails, copy the bad file to `config.json.broken-<ts>` and log it before falling back.

### 2.8 Process-level safety nets
- Add `process.on('unhandledRejection')` and `uncaughtExceptionMonitor` logging in `index.ts`. A stray rejection currently kills the LaunchAgent process, which restarts and marks the run interrupted.
- Give tag worker calls a generous timeout, about 5 minutes per call, so a USB stall can't hang apply or undo forever. On timeout, terminate the worker (`fail` in `tags-async.ts` already recreates it).

### 2.9 Leftovers in shared folders (**ASK** before changing)
- **Where:** `planner.ts:290-298`.
- **Problem:** non-audio files in a folder shared by several albums go to `_leftovers/` as soon as the *first* of those albums is organized, even when the others are still pending.
- **Ask:** should shared-folder extras wait until every album in that folder is organized? Don't change this without an answer.

---

## Phase 3 (P2): UI robustness

- **Stale responses in `useApi`:** a slow earlier request can overwrite a newer one. Add a request counter and drop out-of-order responses. **Where:** `src/lib/api.ts:78-89`.
- **Missed events across an SSE reconnect:** after `onerror` reconnects, the UI never refetches, so anything that happened while it was disconnected (a server restart, a finished job) is missed. On reconnect, send a synthetic `{ type: 'state' }` to the listeners. **Where:** `src/lib/api.ts:48-60`.
- **Run dialog stuck on "running":** if the SSE `job` event is missed, the dialog stays on "running" forever. While `phase === 'running'`, also watch `state.job` from `useApp()`, which comes back on reconnect.
- **Lint warnings:** fix the remaining two `react(set-state-in-effect)` in `review.tsx:60` and the `only-export-components` warning in `status-badge.tsx:30` by moving the constant out. This is a refactor only, with no visual change.

---

## Phase 4: dependencies and security

| Item | Finding | Action |
|---|---|---|
| `minimatch` (moderate, via `shadcn` → `ts-morph`) | dev-only | `npm audit fix` |
| `uuid` < 11.1.1 (moderate, via `node-taglib-sharp`) | The bug needs the `buf` argument, which SlimTunes never passes, so the risk is low. `npm audit fix --force` would *downgrade* taglib to 1.0.0, so **don't**. | Try `"overrides": { "uuid": "^11.1.1" }`. Keep it only if every test passes, including apply/undo with real tag writes. |
| Minor updates | `music-metadata` 12.3.2 → 12.7.0, `vite` 8.3.5 → 8.3.8, `vitest` 5.0.5 → 5.1.1, `tailwindcss`/`@tailwindcss/vite` 4.3.3 → 4.3.5, `oxlint` 1.90 → 1.94, `lucide-react` 1.65 → 1.77, `@vitejs/plugin-react` 6.1.2 → 6.3.0 | Update within the current majors. Then run `grep darwin-x64 package-lock.json` and confirm the x64 bindings are still there for rolldown, lightningcss, Tailwind oxide and oxlint. |
| Token in the log | The server prints `…/?t=<token>` on every start into `~/.slimtunes/server.log`. Under launchd that file is created mode 644. | In `scripts/service.ts`, create the log with mode 600 before bootstrapping. Only print the tokenized URL when it runs interactively (`process.stdout.isTTY` or `SLIMTUNES_OPEN`). `npm run service -- status` already prints it on demand. |
| Node on the mini | `engines` is `>=23.6`, and this Mac runs Node 26. Node 24+ needs macOS 13.5+. A 2018/2019 Intel mini tops out at macOS 15. | No code change. Ask the user to run `node -v` and `sw_vers` on the mini and record the result in `CLAUDE.md`. |

---

## Phase 5: wrap-up

1. Update `CLAUDE.md`:
   - the new invariants: preflight before apply, journal before each op, a scan never deletes rows for folders it couldn't read, the concurrency limit, network timeouts
   - the `limit()` helper
   - the messy-fixture mode
2. Re-run the full end-to-end check against the messy fixture, using a second server on port 4798 with a temporary `SLIMTUNES_HOME` (see CLAUDE.md → Testing), and fake matches through tests. Expected:
   - organize finishes with problems listed, not stopped
   - a fresh preview shows 0 ops
   - undo restores the tree byte-for-byte
3. Report to the user:
   - what was fixed, with tests
   - the open **ASK** items: 1.1 auto-duplicates, 2.3 decisions on shrunk albums, 2.6 `.git` warning, 2.9 shared leftovers
   - what to run on the mini: `git pull && npm install && npm run build && npm run service -- install` (re-install for the new plist), then `npm run service -- status`

## Priority summary

| Phase | Items | Why |
|---|---|---|
| 0 | Repro and messy fixtures | Proves the mini bug, and later phases reuse the fixtures |
| 1 (P0) | 1.1–1.8 | Runs stopping halfway, lost decisions, a journal gap, hangs, a request loop |
| 2 (P1) | 2.1–2.9 | The event-loop invariant, Intel/USB speed, convergence, input validation |
| 3 (P2) | UI robustness | Stale or missed updates |
| 4 | Dependencies and security | Audit findings, minor updates, the token in the log |
| 5 | Docs and the final check | Keeps CLAUDE.md true |
