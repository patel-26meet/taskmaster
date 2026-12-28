import { useQuery } from '@tanstack/react-query'
import { fetchTerminalFiles } from '../../api/client'
import { relativeTime } from '../../lib/format'
import { cn } from '../../lib/utils'

const REFETCH_MS = 10_000

export function useTerminalFiles(id: string | undefined) {
  return useQuery({ queryKey: ['terminal-files', id], queryFn: () => fetchTerminalFiles(id!), enabled: id !== undefined, refetchInterval: REFETCH_MS })
}

export function FilesPanel({ id, now, openPath, onOpen }: { id: string; now: number; openPath: string | null; onOpen: (path: string) => void }) {
  const files = useTerminalFiles(id).data
  if (files === undefined || files.length === 0) return null
  return (
    <aside aria-label="Files" className="flex max-h-[40vh] min-h-0 min-w-0 shrink-0 flex-col overflow-hidden border border-term-line">
      <h2 className="shrink-0 px-3 pt-2.5 text-xs uppercase tracking-wide text-term-dim">
        Files <span className="tabular-nums">{files.length}</span>
      </h2>
      <ul className="min-h-0 flex-1 space-y-px overflow-y-auto p-1.5">
        {files.map((file) => (
          <li key={file.path}>
            <button
              type="button"
              onClick={() => onOpen(file.path)}
              aria-current={openPath === file.path ? 'true' : undefined}
              className={cn('flex w-full min-w-0 flex-col border-l-2 px-2 py-1 text-left text-xs', openPath === file.path ? 'border-term-green bg-term-line/40' : 'border-transparent hover:bg-term-line/20')}
            >
              <span className="truncate text-sm font-bold">{file.name}</span>
              <span className="truncate text-term-dim" title={file.path}>{file.shown}</span>
              <span className="flex gap-2 text-term-dim">
                <span>{relativeTime(file.lastAt, now)}</span>
                {file.exists ? null : <span className="text-term-dim/60">gone</span>}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </aside>
  )
}
