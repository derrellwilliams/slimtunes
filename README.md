# slimtunes

Point it at a messy music folder and it gives you `Artist/Album (Year)/01 - Title.ext`, with clean tags and cover art from [MusicBrainz](https://musicbrainz.org). It's a tiny alternative to Lidarr/Picard that does one thing: **clean up → match → organize**.

<img width="1486" height="1045" alt="Screenshot 2026-11-27 at 3 39 47 PM" src="https://github.com/user-attachments/assets/0c0bf9d0-18be-486d-bf37-1d67d4bbdaee" />
<img width="1486" height="1045" alt="Screenshot 2026-11-27 at 3 39 52 PM" src="https://github.com/user-attachments/assets/37588e1d-723a-440a-bd87-4eb8b01d44e7" />

## What it does

- Scans your folder (MP3, FLAC, M4A, OGG/Opus, WAV, AIFF…) on your Mac, a USB drive or a network share
- Matches albums to MusicBrainz and auto-accepts the confident ones
- Asks you about the rest: partial albums, other editions, untagged files, duplicates, one-file `.cue` rips
- Shows a preview, then moves, renames and tags everything, and adds cover art
- Undo puts it all back
- Sets duplicates aside in `_duplicates/` and extras in `_leftovers/`. It never deletes your music.
- Re-runs only touch what changed. New music: drop it in the folder and hit Rescan.
- Optional: identifies untagged files by sound with [AcoustID](https://acoustid.org) (`brew install chromaprint`, plus a free key in Settings)

## Run it

You need Node 23.6+. Works on Apple Silicon and Intel Macs.

```sh
git clone https://github.com/derrellwilliams/slimtunes
cd slimtunes
npm install && npm run build
npm start                      # opens it in your browser
```

To keep it running in the background (starts at login, restarts if it crashes):

```sh
npm run service -- install     # also: uninstall | restart | status
npm run service -- status      # prints your sign-in link
```

After `git pull`: `npm install && npm run build && npm run service -- install`.

It only listens on `127.0.0.1`. To use it from another computer, run an SSH tunnel to the Mac it runs on (`ssh -N -L 4747:127.0.0.1:4747 you@your-mac.local`), then open the same link there.

## Safe by default

- Every request needs the private key from your sign-in link. Other websites can't reach it.
- Everything goes in a journal, so you can undo it. A file that can't be tagged or moved gets skipped and listed, and the rest still runs.
- Tags are written to a copy and swapped in, so a crash can't corrupt a file.
- If the drive is unplugged, it says so instead of forgetting your library.
- Settings live in `~/.slimtunes` (private to you). MusicBrainz sees the project URL, never your email.

## Hacking on it

```sh
npm run dev                                   # API on :4747, UI on :5173
npm run fixtures -- /tmp/demo --messy         # fake messy library to play with
npm test && npm run typecheck && npm run lint
```
