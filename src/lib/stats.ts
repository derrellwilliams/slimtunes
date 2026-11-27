import type { AlbumStatus } from '../../shared/types'

type ByStatus = Partial<Record<AlbumStatus, number>>

/** Albums waiting on a decision from the user. */
export const needsReview = (s: ByStatus) => (s.review ?? 0) + (s.unmatched ?? 0)

/** Albums the next organize run will file. */
export const readyToOrganize = (s: ByStatus) => (s.matched ?? 0) + (s.accepted ?? 0) + (s.singles ?? 0) + (s.duplicate ?? 0)

export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`
