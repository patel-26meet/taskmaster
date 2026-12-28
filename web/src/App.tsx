import { Outlet } from 'react-router'
import { Nav } from './components/Nav'
import { useDispatchLive } from './hooks/useDispatch'
import { useGlossaryLive } from './hooks/useGlossary'
import { useInboxLive } from './hooks/useInbox'
import { useKbLive } from './hooks/useKb'

/** The frame of every page: the left nav and the page beside it. */
export function App() {
  useGlossaryLive()
  useKbLive()
  useInboxLive()
  useDispatchLive()
  return (
    <div className="flex min-h-dvh">
      <Nav />
      <main className="mx-auto min-w-0 max-w-[120rem] flex-1 px-4 pt-4 pb-12 sm:px-6">
        <Outlet />
      </main>
    </div>
  )
}
