import { describe, expect, it } from 'vitest'

// The guard of test-guard.ts, which vite.config.ts sets up before every test file. Nothing here reaches port 4242 or 5173: the guard stops
// the call before a socket is opened, and that is what is tested. The real fetch is used (the setup file puts it back after each test).

async function failureOf(url: string): Promise<string> {
  try {
    await fetch(url)
    return 'answered'
  } catch (error) {
    const cause = error instanceof Error ? error.cause : undefined
    return cause instanceof Error ? `${cause.message} ${String((cause as { code?: string }).code ?? '')}` : String(error)
  }
}

describe('the guard against the live ports', () => {
  it.each([4242, 5173])('makes a request to port %i fail at once, with the reason', async (port) => {
    const failure = await failureOf(`http://127.0.0.1:${port}/api/sessions`)

    expect(failure).toContain(`a test tried to connect to port ${port}, where the live taskmaster server or Vite dev server listens`)
  })

  it('does not meddle with a request to another port: it goes on to the network, and fails there as a request to a port nobody listens on does', async () => {
    const failure = await failureOf('http://127.0.0.1:61321/')   // nobody listens here, on any machine this is likely to run on

    expect(failure).not.toContain('a test tried to connect')
    expect(failure).toContain('ECONNREFUSED')
  })
})
