import { Worker } from 'node:worker_threads'
import type { TagSnapshot, TagValues } from './tagger.ts'

let worker: Worker | null = null
let nextId = 0
const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()

function getWorker() {
  if (worker) return worker
  const w = new Worker(new URL('./tag-worker.ts', import.meta.url))
  worker = w
  w.on('message', (m: { id: number; result?: unknown; error?: string }) => {
    const p = pending.get(m.id)
    pending.delete(m.id)
    if (m.error) p?.reject(new Error(m.error))
    else p?.resolve(m.result)
  })
  const fail = (e: Error) => {
    if (worker !== w) return // already replaced ('exit' follows 'error')
    for (const p of pending.values()) p.reject(e)
    pending.clear()
    worker = null
  }
  w.on('error', fail)
  // A worker that dies without an 'error' (OOM, native crash, process.exit) would otherwise hang apply/undo forever.
  w.on('exit', (code) => fail(new Error(`Tag worker stopped unexpectedly (exit code ${code})`)))
  // After the listeners: adding a 'message' listener re-refs the port, which kept scripts from ever exiting.
  w.unref()
  return w
}

/** Per call. Generous: a big FLAC with art on a slow USB drive can take a while, but not this long. */
export const tagTimeout = { ms: 5 * 60 * 1000 }

function call<T>(msg: Record<string, unknown>): Promise<T> {
  const id = nextId++
  const w = getWorker()
  return new Promise<T>((resolve, reject) => {
    // A stalled drive can block the worker's sync I/O forever. Kill it: 'exit' rejects everything pending
    // and the next call starts a fresh worker.
    const timer = setTimeout(() => {
      const p = pending.get(id)
      if (!p) return
      pending.delete(id)
      p.reject(new Error(`ETIMEDOUT: the drive stopped responding while ${msg.op === 'write' ? 'writing' : 'reading'} tags`))
      // Stop using it right away: terminate can't interrupt a blocking read, so 'exit' may come much later.
      if (worker === w) worker = null
      void w.terminate()
    }, tagTimeout.ms)
    pending.set(id, {
      resolve: (v) => {
        clearTimeout(timer)
        resolve(v as T)
      },
      reject: (e) => {
        clearTimeout(timer)
        reject(e)
      },
    })
    w.postMessage({ id, ...msg })
  })
}

export const snapshotTags = (path: string) => call<TagSnapshot>({ op: 'snapshot', path })
export const writeTags = (path: string, values: TagValues, art: Buffer | null) => call<void>({ op: 'write', path, values, art })
export const restoreTags = (path: string, snapshot: TagSnapshot) => call<void>({ op: 'restore', path, snapshot })
