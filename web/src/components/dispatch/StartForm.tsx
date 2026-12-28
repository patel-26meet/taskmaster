import { EFFORTS, PERMISSION_MODES, defaultBranch, type DispatchRoute, type DispatchStart } from '@taskmaster/shared'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useId, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import type { StartPreset } from '../../lib/tickets'
import { useKeys } from '../../hooks/useKeys'
import { startDispatch, useBranches, useGroupActions, useGroups, useRepoSuggestions, useRepos, useSetBase } from '../../hooks/useDispatch'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { cn } from '../../lib/utils'
import { Textarea } from '../ui/textarea'

const ROUTES: DispatchRoute[] = ['auto', 'claude', 'cursor']
const SELECT = 'h-7 rounded-none border border-term-line bg-term-bg px-2 text-xs text-term-fg'

/** Asks for a repo's prod branch from its branches (the API does not say which are remote); the choice is saved at once. */
function BasePick({ repo }: { repo: string }) {
  const branches = useBranches(repo, true)
  const setBase = useSetBase()
  const [error, setError] = useState<string | null>(null)
  return (
    <div className="grid gap-1 text-xs text-term-dim">
      <label htmlFor={`base-${repo}`}>{`prod branch for ${repo}?`}</label>
      <select
        id={`base-${repo}`}
        className={SELECT}
        value=""
        onChange={(event) => { setError(null); setBase(repo, event.target.value).catch((failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure))) }}
      >
        <option value="">pick one</option>
        {(branches ?? []).map((name) => <option key={name} value={name}>{name}</option>)}
      </select>
      {error === null ? null : <p role="alert" className="text-term-red">{error}</p>}
    </div>
  )
}

const ICON = 'px-1 text-term-dim hover:text-term-fg active:translate-y-px'

/** The Start form: one POST, then the chat page; an untrusted repo comes back as a failed dispatch and stays here with the steps. */
export function StartForm({ onClose, preset }: { onClose: () => void; preset?: StartPreset }) {
  const id = useId()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const repos = useRepos() ?? []
  const groups = useGroups() ?? []
  const groupActions = useGroupActions()
  const [chosen, setChosen] = useState<string[] | null>(preset !== undefined && preset.repos.length > 0 ? preset.repos : null)
  const [group, setGroup] = useState('')
  const [groupName, setGroupName] = useState('')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [branchEdit, setBranchEdit] = useState<string | null>(preset?.branch ?? null)
  const [reuseBranch, setReuseBranch] = useState(preset?.reuseBranch ?? false)
  const [title, setTitle] = useState(preset?.title ?? '')
  const [brief, setBrief] = useState(preset?.brief ?? '')
  const [route, setRoute] = useState<DispatchRoute>('auto')
  const [model, setModel] = useState('')
  const [effort, setEffort] = useState('')
  const [permissionMode, setPermissionMode] = useState<DispatchStart['permissionMode']>('auto')
  const [useWorktree, setUseWorktree] = useState(true)
  const [posting, setPosting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [trust, setTrust] = useState<string | null>(null)

  const typed = preset === undefined ? undefined : 'text-term-fg'
  const titleRef = useRef<HTMLInputElement>(null)
  const briefRef = useRef<HTMLTextAreaElement>(null)
  useEffect(() => titleRef.current?.focus(), [])
  const known = (name: string) => repos.find((r) => r.repo === name)
  // Until a repo is picked by hand, the picks follow what the server suggests for the title and brief.
  const suggestion = useRepoSuggestions({ title, brief, ...(preset === undefined ? {} : { ticket: preset.ticket }) }, chosen === null)
  const suggested = chosen === null ? (suggestion?.picks ?? []).filter((name) => known(name) !== undefined) : []
  const picks = chosen ?? suggested
  const setPicks = (next: string[] | ((all: string[]) => string[])) => setChosen(typeof next === 'function' ? next(picks) : next)
  const whyOf = (name: string) => (chosen === null ? suggestion?.ranked.find((r) => r.repo === name)?.why.slice(0, 2).join('; ') : undefined)
  const missing = picks.some((name) => known(name) === undefined)
  const needsBase = picks.filter((name) => known(name) !== undefined && known(name)?.base == null)
  const ready = picks.length > 0 && !missing && needsBase.length === 0
  const branch = branchEdit ?? defaultBranch(title, brief)
  const move = (index: number, by: number) => setPicks((all) => {
    const next = [...all]
    const [item] = next.splice(index, 1)
    next.splice(index + by, 0, item as string)
    return next
  })
  const run = (action: Promise<void>) => action.catch((failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)))

  useKeys({
    Escape: () => {
      const field = briefRef.current
      if (field !== null && document.activeElement === field && field.value !== '') field.blur()
      else onClose()
    },
  })

  const submit = async () => {
    if (posting || !ready) return
    setPosting(true)
    setError(null)
    setTrust(null)
    try {
      const body: DispatchStart = {
        ...(title.trim() === '' ? {} : { title: title.trim() }), repo: picks[0] as string, extraRepos: picks.slice(1), ...(useWorktree ? { branch, reuseBranch } : {}), ...(preset === undefined ? {} : { ticket: preset.ticket }), brief, route, model: model.trim() === '' ? null : model.trim(),
        effort: effort === '' ? null : (effort as (typeof EFFORTS)[number]), permissionMode, useWorktree,
      }
      const started = await startDispatch(body)
      if (started.status === 'failed' && /not trusted/i.test(started.error ?? '')) {
        setError(started.error ?? 'could not start')
        setTrust(started.repoDir)
      } else {
        await queryClient.invalidateQueries({ queryKey: ['terminals'] })
        void navigate(`/terminals/${started.id}`)
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setPosting(false)
    }
  }

  const field = (name: string, control: React.ReactNode) => (
    <div className="grid gap-1 text-xs text-term-dim">
      <label htmlFor={`${id}-${name.replaceAll(' ', '-')}`}>{name}</label>
      {control}
    </div>
  )

  return (
    <form
      aria-label="start"
      className="grid gap-3 border border-term-line p-3"
      onSubmit={(event) => {
        event.preventDefault()
        void submit()
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Enter') return
        if (event.metaKey || event.ctrlKey) {
          event.preventDefault()
          void submit()
        } else if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) {
          event.preventDefault()
        }
      }}
    >
      {field('repo', (
        <select id={`${id}-repo`} className={SELECT} value="" onChange={(event) => { setGroup(''); setPicks((all) => [...all, event.target.value]) }}>
          <option value="">add repo…</option>
          {repos.filter((option) => !picks.includes(option.repo)).map((option) => <option key={option.repo} value={option.repo}>{option.repo}</option>)}
        </select>
      ))}
      <ul aria-label="picked repos" className="grid gap-0.5 text-xs">
        {picks.map((name, index) => (
          <li key={name} className="flex items-baseline gap-2">
            <span className={cn('min-w-0 break-words', known(name) === undefined ? 'text-term-red line-through' : 'text-term-fg2')}>{name}</span>
            {index === 0 ? <span className="text-term-green">main</span> : null}
            {whyOf(name) === undefined ? null : <span className="min-w-0 break-words text-term-dim">{`suggested: ${whyOf(name) ?? ''}`}</span>}
            <span className="ml-auto flex">
              <button type="button" className={ICON} aria-label={`up ${name}`} disabled={index === 0} onClick={() => move(index, -1)}>↑</button>
              <button type="button" className={ICON} aria-label={`down ${name}`} disabled={index === picks.length - 1} onClick={() => move(index, 1)}>↓</button>
              <button type="button" className={ICON} aria-label={`remove ${name}`} onClick={() => setPicks((all) => all.filter((x) => x !== name))}>x</button>
            </span>
          </li>
        ))}
      </ul>
      {missing ? <p className="text-xs text-term-red">a repo in this group is gone; remove it to start</p> : null}
      {needsBase.map((name) => <BasePick key={name} repo={name} />)}
      <div className="flex flex-wrap items-end gap-3">
        {field('group', (
          <select
            id={`${id}-group`}
            className={SELECT}
            value={group}
            onChange={(event) => {
              setGroup(event.target.value)
              setConfirmDelete(false)
              const found = groups.find((g) => g.slug === event.target.value)
              if (found !== undefined) setPicks(found.repos)
            }}
          >
            <option value="">none</option>
            {groups.map((option) => <option key={option.slug} value={option.slug}>{option.name}</option>)}
          </select>
        ))}
        {group === '' ? null : (
          <Button
            type="button"
            variant="ghost"
            onBlur={() => setConfirmDelete(false)}
            onClick={() => {
              if (!confirmDelete) { setConfirmDelete(true); return }
              setConfirmDelete(false)
              void run(groupActions.remove(group).then(() => setGroup('')))
            }}
          >
            {confirmDelete ? 'confirm delete' : 'delete group'}
          </Button>
        )}
        {field('group name', <Input id={`${id}-group-name`} value={groupName} onChange={(event) => setGroupName(event.target.value)} />)}
        <Button type="button" variant="ghost" disabled={groupName.trim() === '' || picks.length === 0} onClick={() => void run(groupActions.save(groupName.trim(), picks).then(() => setGroupName('')))}>save as group</Button>
      </div>
      {field('title', <Input id={`${id}-title`} ref={titleRef} data-start-title className={typed} value={title} maxLength={80} placeholder="optional: Claude names it" onChange={(event) => setTitle(event.target.value)} />)}
      {field('brief', <Textarea id={`${id}-brief`} ref={briefRef} rows={6} className={typed} value={brief} onChange={(event) => setBrief(event.target.value)} />)}
      {useWorktree ? (<div className="flex flex-wrap items-end gap-3">
        {field('branch', <Input id={`${id}-branch`} className={typed} value={branch} onChange={(event) => setBranchEdit(event.target.value)} />)}
        <label className="flex items-center gap-2 pb-1.5 text-xs text-term-fg2">
          <input type="checkbox" className="size-3.5 accent-term-green" checked={reuseBranch} onChange={(event) => setReuseBranch(event.target.checked)} />
          reuse existing branch
        </label>
        {preset?.hint == null ? null : <p className="basis-full text-xs text-term-dim">{preset.hint}</p>}
      </div>) : null}
      <div className="flex flex-wrap gap-3">
        {field('engine', (
          <select id={`${id}-engine`} className={SELECT} value={route} onChange={(event) => setRoute(event.target.value as DispatchRoute)}>
            {ROUTES.map((option) => <option key={option} value={option}>{option}</option>)}
          </select>
        ))}
        {field('model', <Input id={`${id}-model`} value={model} placeholder="default" onChange={(event) => setModel(event.target.value)} />)}
        {field('effort', (
          <select id={`${id}-effort`} className={SELECT} value={effort} onChange={(event) => setEffort(event.target.value)}>
            <option value="">default</option>
            {EFFORTS.map((option) => <option key={option} value={option}>{option}</option>)}
          </select>
        ))}
        {field('permission mode', (
          <select id={`${id}-permission-mode`} className={SELECT} value={permissionMode} onChange={(event) => setPermissionMode(event.target.value as DispatchStart['permissionMode'])}>
            {PERMISSION_MODES.map((option) => <option key={option} value={option}>{option}</option>)}
          </select>
        ))}
      </div>
      <label className="flex items-center gap-2 text-xs text-term-fg2">
        <input type="checkbox" className="size-3.5 accent-term-green" checked={useWorktree} onChange={(event) => setUseWorktree(event.target.checked)} />
        worktree
      </label>
      {error === null ? null : (
        <div role="alert" className="text-xs text-term-red">
          <p>{error}</p>
          {trust === null ? null : <p className="text-term-dim">{`run \`claude\` once in ${trust} and accept the trust prompt, then start again`}</p>}
        </div>
      )}
      <div className="flex items-center gap-3">
        <Button type="submit" disabled={posting || !ready}>{posting ? 'starting…' : '[cmd+enter] start'}</Button>
        {picks.length === 0 ? (preset === undefined
          ? <span className="text-xs text-term-dim">pick a repo</span>
          : <span className="text-xs text-term-amber">pick a repo to start</span>) : null}
        <Button type="button" variant="ghost" onClick={onClose}>[esc] cancel</Button>
      </div>
    </form>
  )
}
