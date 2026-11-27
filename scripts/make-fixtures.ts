// Builds a deliberately messy library for trying SlimTunes end to end.
// Usage: npm run fixtures -- /tmp/slimtunes-demo [--messy] [--albums 2000 [--tracks 10]]
//   --messy   adds failure cases: a second copy of an organized album, colliding destinations, a corrupt file, a case-only rename, a locked folder
//   --albums  adds N generated albums of --tracks files each (2000 × 10 = 20,000 files) for timing checks
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { writeAudio } from './fixture-audio.ts'

const args = parseArgs({
  allowPositionals: true,
  options: { messy: { type: 'boolean', default: false }, albums: { type: 'string', default: '0' }, tracks: { type: 'string', default: '10' } },
})
const out = path.resolve(args.positionals[0] ?? 'fixtures-library')
mkdirSync(out, { recursive: true })

const m = (s: string) => s.split(':').reduce((a, b) => a * 60 + Number(b), 0)

// 1. A full album with sloppy names, a .cue and an old cover — should auto-match.
const discovery = [
  ['One More Time', '5:20'], ['Aerodynamic', '3:27'], ['Digital Love', '4:58'], ['Harder, Better, Faster, Stronger', '3:44'],
  ['Crescendolls', '3:31'], ['Nightvision', '1:44'], ['Superheroes', '3:57'], ['High Life', '3:22'], ['Something About Us', '3:51'],
  ['Voyager', '3:47'], ['Veridis Quo', '5:45'], ['Short Circuit', '3:26'], ['Face to Face', '4:00'], ['Too Long', '10:00'],
] as const
discovery.forEach(([title, len], i) =>
  writeAudio(path.join(out, 'daft punk - discovery', `${String(i + 1).padStart(2, '0')} ${title.toLowerCase()}.mp3`), m(len), {
    title: title.toLowerCase(),
    artist: 'daft punk',
    album: 'discovery',
    track: i + 1,
  }),
)
writeFileSync(path.join(out, 'daft punk - discovery', 'discovery.cue'), 'REM fake cue\n')
writeFileSync(path.join(out, 'daft punk - discovery', 'folder.jpg'), 'not really a jpeg')

// 2. A lossless duplicate of one track sitting next to the MP3.
writeAudio(path.join(out, 'daft punk - discovery', '01 one more time.wav'), m('5:20'), { title: 'One More Time', artist: 'Daft Punk', album: 'discovery', track: 1 })

// 3. A partial album — 4 of 12 tracks.
const okc = [['Airbag', '4:44', 1], ['Paranoid Android', '6:23', 2], ['Karma Police', '4:21', 6], ['No Surprises', '3:49', 10]] as const
for (const [title, len, n] of okc)
  writeAudio(path.join(out, 'Music', 'Radiohead', 'OK Computer', `${n} - ${title}.mp3`), m(len), { title, artist: 'Radiohead', album: 'OK Computer', track: n })

// 4. Untagged files — need fingerprinting or a manual search.
writeAudio(path.join(out, 'unsorted', 'track01.mp3'), 200)
writeAudio(path.join(out, 'unsorted', 'track02.mp3'), 185)

// 5. A second copy of Discovery elsewhere — duplicate album.
discovery.slice(0, 3).forEach(([title, len], i) =>
  writeAudio(path.join(out, 'old ipod', 'Discovery', `${i + 1}.mp3`), m(len), { title, artist: 'Daft Punk', album: 'Discovery', track: i + 1 }),
)

if (args.values.messy) {
  // 6. Already organized, plus a second copy in a dated download folder (the Mac mini "stops halfway" case).
  discovery.slice(0, 3).forEach(([title, len], i) => {
    const n = String(i + 1).padStart(2, '0')
    writeAudio(path.join(out, 'Daft Punk', 'Discovery (2001)', `${n} - ${title}.mp3`), m(len), { title, artist: 'Daft Punk', albumArtist: 'Daft Punk', album: 'Discovery', track: i + 1, year: 2001 })
    writeAudio(path.join(out, '11-27', 'discovery', `${n} ${title.toLowerCase()}.mp3`), m(len), { title: title.toLowerCase(), artist: 'daft punk', album: 'discovery', track: i + 1 })
  })

  // 7. Two files whose destinations collide: a second Airbag in another folder, same album and track number.
  writeAudio(path.join(out, 'downloads', 'okc', '01 airbag.mp3'), m('4:44'), { title: 'Airbag', artist: 'Radiohead', album: 'OK Computer', track: 1 })

  // 8. A corrupt "MP3": random bytes, next to a good file.
  writeAudio(path.join(out, 'Broken Band', 'Bad Rip', '01 fine.mp3'), 120, { title: 'Fine', artist: 'Broken Band', album: 'Bad Rip', track: 1 })
  // Text, not random bytes: random data sometimes contains an MPEG sync word, and then taglib happily tags it.
  writeFileSync(path.join(out, 'Broken Band', 'Bad Rip', '02 corrupt.mp3'), Buffer.alloc(64 * 1024, 'this is not audio '))

  // 9. Case-only rename: correctly tagged, but the folder is "homework (1997)" and the destination "Homework (1997)".
  //    On case-insensitive APFS this lands inside the organized "Daft Punk/" folder from case 6.
  const homework = [['Revolution 909', '5:26'], ['Da Funk', '5:28'], ['Around the World', '7:09']] as const
  homework.forEach(([title, len], i) =>
    writeAudio(path.join(out, 'daft punk', 'homework (1997)', `0${i + 1} - ${title}.mp3`), m(len), { title, artist: 'Daft Punk', albumArtist: 'Daft Punk', album: 'Homework', track: i + 1, year: 1997 }),
  )

  // 10. A folder the server can't read. Restore with: chmod 755 "<dir>/locked"
  writeAudio(path.join(out, 'locked', 'Hidden Album', '01 song.mp3'), 100, { title: 'Song', artist: 'Locked Band', album: 'Hidden Album', track: 1 })
  chmodSync(path.join(out, 'locked'), 0o000)
}

const albums = Number(args.values.albums)
const tracks = Number(args.values.tracks)
for (let a = 1; a <= albums; a++) {
  const artist = `Artist ${String(Math.ceil(a / 4)).padStart(4, '0')}`
  const album = `Album ${String(a).padStart(4, '0')}`
  for (let t = 1; t <= tracks; t++)
    writeAudio(path.join(out, 'bulk', `${artist} - ${album}`, `${String(t).padStart(2, '0')} track ${t}.mp3`), 1, { title: `Track ${t}`, artist, album, track: t })
  if (a % 100 === 0) console.log(`${a}/${albums} albums`)
}

console.log(`Fixture library written to ${out}${args.values.messy ? ' (messy; "locked/" is chmod 000)' : ''}`)
