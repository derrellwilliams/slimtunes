/**
 * Map over items with at most `n` running at once. Keeps file handles bounded: a LaunchAgent's
 * default soft limit is 256 open files, and slow USB drives get no faster with more in flight.
 */
export async function limit<T, R>(n: number, items: Iterable<T>, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const list = [...items]
  const out = new Array<R>(list.length)
  let next = 0
  const worker = async () => {
    while (next < list.length) {
      const i = next++
      out[i] = await fn(list[i], i)
    }
  }
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, worker))
  return out
}

/** Error code from a Node fs error, if any. */
export function errCode(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException | undefined)?.code
}
