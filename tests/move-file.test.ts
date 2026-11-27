import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { moveFile } from '../server/move-file.ts'

const roots: string[] = []
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'slimtunes-move-'))
  roots.push(root)
  const from = path.join(root, 'source.flac'), to = path.join(root, 'target.flac')
  await writeFile(from, Buffer.alloc(1024 * 1024, 42))
  return { root, from, to }
}
const crossDevice = { rename: async () => { throw Object.assign(new Error('Different device'), { code: 'EXDEV' }) } }
test('cross-device copy preserves bytes, reports progress, removes source and temporary copy', async () => {
  const { root, from, to } = await fixture()
  const original = await readFile(from)
  let bytes = 0
  await moveFile(from, to, (n) => { bytes = n }, crossDevice)
  expect(await readFile(to)).toEqual(original)
  expect(bytes).toBe(original.length)
  expect(await readdir(root)).toEqual(['target.flac'])
})
test('failed copy preserves source and cleans temporary output', async () => {
  const { root, from, to } = await fixture()
  await expect(moveFile(from, to, () => { throw new Error('copy failed') }, crossDevice)).rejects.toThrow('copy failed')
  expect(await readdir(root)).toEqual(['source.flac'])
  expect((await readFile(from)).length).toBe(1024 * 1024)
})
test('existing destination is never overwritten', async () => {
  const { from, to } = await fixture()
  await writeFile(to, 'keep me')
  await expect(moveFile(from, to)).rejects.toThrow('Destination already exists')
  expect(await readFile(to, 'utf8')).toBe('keep me')
})
