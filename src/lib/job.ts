import { useEffect, useState } from 'react'
import type { Job } from '../../shared/types'
import { useServerEvents } from './api'
import { useApp } from './app'

export const JOB_LABEL: Record<Job['kind'], string> = {
  scan: 'Reading your files',
  match: 'Matching with MusicBrainz',
  plan: 'Building the preview',
  apply: 'Organizing your library',
  undo: 'Putting everything back',
  fingerprint: 'Fingerprinting',
}

/** Live progress for whatever the server is doing. */
export function useJob() {
  const { state } = useApp()
  const [job, setJob] = useState<Job | null>(state?.job ?? null)
  useEffect(() => setJob(state?.job ?? null), [state?.job])
  useServerEvents((e) => {
    if (e.type === 'job') setJob(e.job)
  })
  return job
}

export const isRunning = (job: Job | null, ...kinds: Job['kind'][]) => job?.status === 'running' && (!kinds.length || kinds.includes(job.kind))

// One job runs at a time, so a single pace tracker is enough.
let pace: { kind: Job['kind']; t: number; done: number } | null = null

/** "about 4 min left", from the pace so far. Null until there's enough to go on. */
export function etaFor(job: Job | null): string | null {
  if (!job || job.status !== 'running' || !job.total) return null
  const now = Date.now()
  if (!pace || pace.kind !== job.kind || job.done < pace.done) pace = { kind: job.kind, t: now, done: job.done }
  const did = job.done - pace.done
  if (did < 3) return null
  const left = ((now - pace.t) / did) * (job.total - job.done)
  if (left < 45_000) return 'less than a minute left'
  const mins = Math.round(left / 60_000)
  return mins >= 90 ? `about ${Math.round(mins / 60)} h left` : `about ${mins} min left`
}
