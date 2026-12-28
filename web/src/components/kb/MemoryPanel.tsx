import { useQuery } from '@tanstack/react-query'
import type { MemoryFile } from '@taskmaster/shared'
import { fetchMemoryFile } from '../../api/client'
import { Alert } from '../Alert'

interface MemoryPanelProps {
  files: MemoryFile[]
  selectedPath: string | null
  onOpen: (file: MemoryFile) => void
}

/** The memory files of Claude Code's projects, grouped by project and read-only; a click opens one. */
export function MemoryPanel({ files, selectedPath, onOpen }: MemoryPanelProps) {
  const projects = new Map<string, MemoryFile[]>()
  for (const file of files) projects.set(file.project, [...(projects.get(file.project) ?? []), file])
  return (
    <section aria-label="Memory folders" className="flex flex-col gap-3">
      <h2 className="text-sm font-bold text-term-fg">Memory folders</h2>
      {files.length === 0 ? <p className="text-sm text-term-dim">no memory files</p> : null}
      {[...projects].toSorted(([a], [b]) => a.localeCompare(b)).map(([project, members]) => (
        <div key={project}>
          <h3 className="mb-1 truncate font-mono text-xs text-term-dim" title={project}>{project}</h3>
          <ul className="flex flex-col border-t border-term-line">
            {members.toSorted((a, b) => a.name.localeCompare(b.name)).map((file) => (
              <li key={file.path} className="border-b border-term-line">
                <button
                  type="button"
                  aria-current={file.path === selectedPath ? 'true' : undefined}
                  onClick={() => onOpen(file)}
                  className="flex w-full items-baseline justify-between gap-2 px-2 py-1 text-left text-sm text-term-fg transition-colors hover:bg-term-panel aria-[current=true]:bg-term-panel"
                >
                  <span className="min-w-0 truncate">{file.name}</span>
                  <span className="shrink-0 font-mono text-2xs tabular-nums text-term-dim">{file.bytes} B</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  )
}

/** One memory file as plain text; the server's message for a path it turns down (403) or cannot find (404) is shown. */
export function MemoryFileView({ path }: { path: string }) {
  const file = useQuery({ queryKey: ['memory', 'file', path], queryFn: () => fetchMemoryFile(path) })
  if (file.isPending) return <p className="px-6 text-sm text-term-dim">loading…</p>
  if (file.isError) return <div className="px-6"><Alert>Could not read the file: {file.error.message}</Alert></div>
  return <pre className="mx-6 mb-6 overflow-auto border border-term-line bg-term-panel p-3 break-words font-mono text-xs whitespace-pre-wrap">{file.data.text}</pre>
}
