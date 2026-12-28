import { Navigate, type RouteObject, useParams, useSearchParams } from 'react-router'
import { App } from './App'
import { Activity } from './pages/Activity'
import { Board } from './pages/Board'
import { Dispatch } from './pages/Dispatch'
import { DispatchChat } from './pages/DispatchChat'
import { Inbox } from './pages/Inbox'
import { Glossary } from './pages/Glossary'
import { Knowledge } from './pages/Knowledge'
import { Terminals } from './pages/Terminals'
import { Ticket } from './pages/Ticket'
import { Tickets } from './pages/Tickets'

/** The glossary, on its Proposals tab when the link says so (the Knowledge page sends a promoted note there). */
function GlossaryRoute() {
  const [params] = useSearchParams()
  return <Glossary initialTab={params.get('tab') === 'proposals' ? 'proposals' : undefined} />
}

/** Old links to the removed session page land on the session's terminal. */
function SessionRedirect() {
  const { id } = useParams()
  return <Navigate to={`/terminals/${encodeURIComponent(id ?? '')}`} replace />
}

/** Every page of the app, inside the frame of `App` (kept apart from `main.tsx` so that a test can render it). */
export const routes: RouteObject[] = [
  {
    path: '/',
    element: <App />,
    children: [
      { index: true, element: <Board /> },
      { path: 'terminals', element: <Terminals /> },
      { path: 'terminals/:id', element: <Terminals /> },
      { path: 'inbox', element: <Inbox /> },
      { path: 'tickets', element: <Tickets /> },
      { path: 'tickets/:key', element: <Ticket /> },
      { path: 'dispatch', element: <Dispatch /> },
      { path: 'dispatch/:id', element: <DispatchChat /> },
      { path: 'activity', element: <Activity /> },
      { path: 'glossary', element: <GlossaryRoute /> },
      { path: 'knowledge', element: <Knowledge /> },
      { path: 'sessions/:id', element: <SessionRedirect /> },
    ],
  },
]
