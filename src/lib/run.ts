import { useSyncExternalStore } from 'react'
import type { Plan } from '../../shared/types'

/** An organize or undo run, driven by the run dialog from confirmation through progress to the result. */
export type RunRequest =
  | { kind: 'apply'; exclude: string[]; albums: number; counts: Pick<Plan['counts'], 'moves' | 'tagWrites' | 'art'> }
  | { kind: 'undo'; runId: number; albums: number }

export interface RunState {
  request: RunRequest
  phase: 'confirm' | 'running' | 'done' | 'error'
  error?: string
}

let current: RunState | null = null
const subs = new Set<() => void>()
const notify = () => subs.forEach((f) => f())

export const openRun = (request: RunRequest) => {
  current = { request, phase: 'confirm' }
  notify()
}
export const updateRun = (patch: Partial<RunState>) => {
  if (!current) return
  current = { ...current, ...patch }
  notify()
}
export const closeRun = () => {
  current = null
  notify()
}

export const useRun = () =>
  useSyncExternalStore(
    (f) => {
      subs.add(f)
      return () => void subs.delete(f)
    },
    () => current,
  )
