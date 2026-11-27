import { EventEmitter } from 'node:events'
import type { Job, JobKind, ServerEvent } from '../shared/types.ts'

export const bus = new EventEmitter()
bus.setMaxListeners(50)

export function emit(e: ServerEvent) {
  bus.emit('event', e)
}

let current: Job | null = null
let lastEmit = 0
/** Held by a multi-step pipeline (scan → match → plan) so nothing else can start between its steps. */
let reserved = false

export function currentJob() {
  return current
}

/** True while a job or a pipeline holds the lock. */
export function isBusy() {
  return current?.status === 'running' || reserved
}

function assertIdle() {
  if (current?.status === 'running' || reserved) throw new HttpError(409, `Busy: ${current?.kind ?? 'another job'} is still running`)
}

/** Run one job at a time; progress is broadcast over SSE (throttled). */
export async function runJob<T>(kind: JobKind, fn: (progress: (done: number, total: number, message?: string) => void) => Promise<T>) {
  assertIdle()
  return execute(kind, fn)
}

async function execute<T>(kind: JobKind, fn: (progress: (done: number, total: number, message?: string) => void) => Promise<T>) {
  current = { kind, status: 'running', done: 0, total: 0, message: '' }
  emit({ type: 'job', job: current })
  const progress = (done: number, total: number, message = '') => {
    current = { kind, status: 'running', done, total, message }
    const now = Date.now()
    if (now - lastEmit > 150 || done === total) {
      lastEmit = now
      emit({ type: 'job', job: current })
    }
  }
  try {
    const out = await fn(progress)
    current = { ...current, status: 'done', message: current.message }
    emit({ type: 'job', job: current })
    return out
  } catch (err) {
    current = { ...current, status: 'error', message: err instanceof Error ? err.message : String(err) }
    emit({ type: 'job', job: current })
    console.error(err)
    throw err
  }
}

/** Fire-and-forget wrapper: the HTTP request returns immediately, the UI follows along via SSE. */
export function startJob(kind: JobKind, fn: Parameters<typeof runJob>[1]) {
  assertIdle()
  runJob(kind, fn).catch(() => {})
}

type Step = <T>(kind: JobKind, fn: (progress: (done: number, total: number, message?: string) => void) => Promise<T>) => Promise<T>

/**
 * Run several jobs back to back as one unit: other jobs get a 409 until the last step finishes, instead of
 * slipping into the gap between steps (which used to make the next step 409 and silently never run).
 * Throws 409 right away if something is already running. Errors are logged, not dropped.
 */
export function startPipeline(name: string, body: (step: Step) => Promise<void>): Promise<void> {
  assertIdle()
  reserved = true
  return body(execute)
    .catch((err) => console.error(`${name} stopped:`, err instanceof Error ? err.message : err))
    .finally(() => {
      reserved = false
    })
}

export class HttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}
