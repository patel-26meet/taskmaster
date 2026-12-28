import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query'
import type { ActivityEvent } from '@taskmaster/shared'
import { useEffect, useEffectEvent, useMemo, useState } from 'react'
import { fetchActivity, subscribe } from '../api/client'

export type ActivityKind = ActivityEvent['kind']

export interface FeedFilter {
  /** The one repo whose events are wanted; null for every repo. */
  repo: string | null
  /** The kinds whose events are wanted. */
  kinds: ReadonlySet<ActivityKind>
}

export interface ActivityFeed {
  /** The events to show, newest first; undefined until the list has been read. */
  events: ActivityEvent[] | undefined
  /** Every repo that has turned up so far, in order, for the filter to choose from. */
  repos: string[]
  /** The events are those of the filter before this one, narrowed to this one: the list for this one is still being read. */
  loading: boolean
  /** Why the last read of the list failed, when it did. */
  error: Error | null
}

// What the server gives when it is not asked for a limit. The feed holds no more than that, so what is on screen is what a reload shows.
const FEED_LIMIT = 200

const activityKey = (repo: string | null, kind: ActivityKind | null) => ['activity', repo, kind] as const

/**
 * What an event is, for telling one from another: the ledger row it came from, or its own id when it has none. The list and the
 * stream can both give the same event, and it is one event.
 */
export function eventKey(event: ActivityEvent): string {
  return event.ledgerId ?? event.id
}

/**
 * The events that came over the stream with one more in them. The server lists events newest first, and among events of one time the
 * last written first: the new one goes in front of the first event that is not newer than it, which is the top unless it is late
 * (a spawn or a prompt is dated by when it happened, and is found a moment after). One that is already held changes nothing.
 *
 * What is held is the newest 200 (what the list the server is asked for would have, and what a reload shows) and the newest 200 of the
 * events that are `wanted` on screen: the chips can leave out every one of the newest 200, and events that are not shown must not push
 * out the ones that are. That is 400 at the most.
 */
export function withEvent(held: readonly ActivityEvent[], event: ActivityEvent, wanted: (event: ActivityEvent) => boolean): readonly ActivityEvent[] {
  const key = eventKey(event)
  if (held.some((one) => eventKey(one) === key)) return held
  const place = held.findIndex((one) => one.at <= event.at)
  const newestFirst = place === -1 ? [...held, event] : held.toSpliced(place, 0, event)
  let shown = 0
  return newestFirst.filter((one, index) => {
    const isShown = wanted(one)
    if (isShown) shown += 1
    return index < FEED_LIMIT || (isShown && shown <= FEED_LIMIT)
  })
}

/**
 * The events of the stream and the events of the list as one list, newest first: both are in that order already, so this is a merge
 * of the two and not a sort, and an event that is in both is there once. Only `wanted` events are kept, and no more than the feed holds.
 */
function mergeFeed(live: readonly ActivityEvent[], listed: readonly ActivityEvent[], wanted: (event: ActivityEvent) => boolean): ActivityEvent[] {
  const merged: ActivityEvent[] = []
  const seen = new Set<string>()
  let nextLive = 0
  let nextListed = 0
  while (merged.length < FEED_LIMIT && (nextLive < live.length || nextListed < listed.length)) {
    // On a tie the stream's event goes first: it was written after the list was read.
    const fromLive = nextListed === listed.length || (nextLive < live.length && live[nextLive].at >= listed[nextListed].at)
    const event = fromLive ? live[nextLive++] : listed[nextListed++]
    if (!wanted(event) || seen.has(eventKey(event))) continue
    seen.add(eventKey(event))
    merged.push(event)
  }
  return merged
}

/**
 * Whether the list the server is asked for has an event: it is of the repo, when one is asked for, and of the kind, when the server is
 * asked for one (which it is when one kind only is on). The chips are not that: see `isWanted`.
 */
function isCovered(event: ActivityEvent, repo: string | null, kind: ActivityKind | null): boolean {
  return (repo === null || event.repo === repo) && (kind === null || event.kind === kind)
}

/** Whether the filter wants an event on screen: it is of the repo, when one is asked for, and of a kind that is on. */
function isWanted(event: ActivityEvent, repo: string | null, kinds: ReadonlySet<ActivityKind>): boolean {
  return (repo === null || event.repo === repo) && kinds.has(event.kind)
}

/** The repos with those of `names` that are repos (an event that has none has '' for it); the same set when there is nothing to add. */
function withRepos(known: ReadonlySet<string>, names: readonly string[]): ReadonlySet<string> {
  const added = names.filter((name) => name !== '' && !known.has(name))
  return added.length === 0 ? known : new Set([...known, ...added])
}

/**
 * The activity feed, live: the newest 200 events of GET /api/activity, with the events that arrive over the stream put among them.
 *
 * The server is asked for the repo (it looks through the whole ledger for it, so that the older events of a repo that has been quiet
 * are found) and, when one kind only is on, for the kind: it takes one kind, so for several the list is not narrowed by kind there.
 * The chips are narrower than that. The events, from the list and from the stream, are narrowed to the repo and the chips as they are
 * shown, which also narrows the list that stays on screen while the list for a new filter is read.
 *
 * The stream's events are kept apart from the lists the server gives, and put together when they are shown. A list is read at one
 * moment and arrives at a later one, and an event that came in between is not in it: a list that replaced the stream's events would
 * lose it. What is kept is what the list the server is asked for would have, the newest 200, and not only what the chips want: with
 * two kinds on or more a chip can be switched off and on again with no read, and the events of its kind that came meanwhile have to be
 * there. That also stops the events of a busy repo from pushing out those of one that has been quiet. On top of those 200 the newest
 * 200 that the chips want are kept (400 at the most), so that events of a kind that is off, in their hundreds, do not push out the
 * events that are on screen.
 *
 * The stream replays nothing, so what happened before it opened is in the list and nowhere else: whenever the stream opens the list is
 * read again. A read that is on its way when it opens for the first time (the page has just loaded) is left to finish; one that is not,
 * because it failed or finished before the stream opened, is read again, and after a failure every read on its way is started over.
 */
export function useActivity({ repo, kinds }: FeedFilter): ActivityFeed {
  const queryClient = useQueryClient()
  const [live, setLive] = useState<readonly ActivityEvent[]>([])
  const [known, setKnown] = useState<ReadonlySet<string>>(() => new Set())
  // The server takes one kind. With several wanted it is asked for none, and the events are narrowed here.
  const kind = kinds.size === 1 ? [...kinds][0] : null

  const query = useQuery({
    queryKey: activityKey(repo, kind),
    queryFn: () => fetchActivity({ limit: FEED_LIMIT, ...(repo === null ? {} : { repo }), ...(kind === null ? {} : { kind }) }),
    placeholderData: keepPreviousData,
  })

  // A frame of the stream. Its repo is one to choose from, whatever the filter says of the event. The event is kept when the list the
  // server is asked for has it, and with it goes whatever was kept for the list before and is not in this one (it would take the place
  // of events that are). Which kinds are on is not asked of the event, but it counts for what is held with it: the newest 200, and the
  // newest 200 that are on now (`withEvent`). That is worked out when an event comes in, with the chips as they are then, and not when a
  // chip is switched: a chip switched off and on again with nothing coming in between changes nothing, and what is held and is not
  // wanted is not shown, because the events are narrowed to the chips when they are shown.
  const receive = useEffectEvent((incoming: ActivityEvent) => {
    setKnown((current) => withRepos(current, [incoming.repo]))
    if (isCovered(incoming, repo, kind)) {
      setLive((held) => withEvent(held.filter((one) => isCovered(one, repo, kind)), incoming, (one) => isWanted(one, repo, kinds)))
    }
  })

  useEffect(() => {
    let opens = 0
    return subscribe({
      // Every open reads the list again. The first time, a read that is on its way is left alone (it is the page's first read); after
      // that a read on its way is started over, since the list that is wanted is the newest.
      open: () => {
        opens += 1
        void queryClient.invalidateQueries({ queryKey: ['activity'] }, { cancelRefetch: opens > 1 })
      },
      activity: (incoming) => receive(incoming),
    })
  }, [queryClient])

  const listed = query.data
  const events = useMemo(
    () => (listed === undefined ? undefined : mergeFeed(live, listed, (event) => isWanted(event, repo, kinds))),
    [live, listed, repo, kinds],
  )

  // The repos that have turned up only add up: the list of one repo has that repo's events and no other's, and the others are still
  // there to be chosen.
  const listedRepos = useMemo(() => (listed ?? []).map((event) => event.repo), [listed])
  const grown = withRepos(known, repo === null ? listedRepos : [...listedRepos, repo])
  if (grown !== known) setKnown(grown)
  const repos = useMemo(() => [...known].toSorted((a, b) => a.localeCompare(b)), [known])

  return { events, repos, loading: query.isPlaceholderData, error: query.error }
}
