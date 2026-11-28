import { FolderSearch, RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { AlbumList } from '@/components/album-list'
import { FolderPicker } from '@/components/folder-picker'
import { PageHeader } from '@/components/page-header'
import { Pipeline } from '@/components/pipeline'
import { Button } from '@/components/ui/button'
import { api } from '@/lib/api'
import { useApp } from '@/lib/app'
import { isRunning, useJob } from '@/lib/job'

export function LibraryPage() {
  const { state, go } = useApp()
  const [picker, setPicker] = useState(false)
  const job = useJob()
  const busy = isRunning(job)
  const scan = () => api('/scan', { body: {} }).catch((e) => toast.error(e.message))

  // Picking a folder starts the whole pipeline: scan, then match, with no further clicks.
  const chooseRoot = async (root: string) => {
    try {
      await api('/library', { body: { root } })
      await api('/scan', { body: {} })
    } catch (e) {
      toast.error((e as Error).message)
    }
  }

  if (!state?.libraryRoot) {
    return (
      <div className="flex min-h-[70svh] flex-col items-center justify-center text-center">
        <div className="mb-6 flex size-14 items-center justify-center rounded-xl border bg-card/40">
          <FolderSearch className="size-6 text-muted-foreground" />
        </div>
        <h1 className="type-display max-w-xl">Point SlimTunes at your music</h1>
        <p className="type-body mt-5 max-w-md text-muted-foreground">
          It reads every file, matches it to MusicBrainz and fetches album art on its own. You only step in for the albums it isn’t sure about. Nothing moves
          until you say so.
        </p>
        <Button size="lg" className="mt-8 h-10 px-5" onClick={() => setPicker(true)}>
          Choose music folder
        </Button>
        <FolderPicker open={picker} onOpenChange={setPicker} onPick={chooseRoot} />
      </div>
    )
  }

  return (
    <>
      <PageHeader
        wordmark
        title="Library"
        description={<span className="type-path">{state.libraryRoot}</span>}
        actions={
          <>
            <Button variant="outline" onClick={() => setPicker(true)}>
              Change folder
            </Button>
            <Button variant="outline" disabled={busy} onClick={() => void scan()}>
              <RefreshCw /> Rescan
            </Button>
          </>
        }
      />
      <FolderPicker open={picker} onOpenChange={setPicker} onPick={chooseRoot} initial={state.libraryRoot} />
      <Pipeline state={state} job={job} go={go} onScan={() => void scan()} onMatch={() => api('/match', { body: {} }).catch((e) => toast.error(e.message))} />
      <AlbumList />
    </>
  )
}
