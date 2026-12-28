import { describe, expect, it } from 'vitest'
import config from './vite.config.ts'

// What the dev server does with the origin of a request (final minor 5). The API server answers 403 to a Host that is not the machine's own
// and, since this change, to an Origin that is not either; this is the side of the page.

describe('the dev server', () => {
  it('sends no CORS headers: Vite answers every origin with Access-Control-Allow-Origin: * unless it is told not to, and a page from any other site could then read the board and the API behind its proxy', () => {
    expect(config.server?.cors).toBe(false)
  })

  it('passes the browser\'s own Host on to the API, which answers 403 to any other', () => {
    expect(config.server?.proxy?.['/api']).toMatchObject({ target: 'http://localhost:4242', changeOrigin: false })
  })
})
