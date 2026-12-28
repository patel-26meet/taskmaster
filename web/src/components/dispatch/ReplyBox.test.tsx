import { QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { stubEventSource } from '../../test/fakes'
import { dispatch, dispatchRun } from '../../test/fixtures'
import { testQueryClient } from '../../test/queryClient'
import { ReplyBox } from './ReplyBox'

type Answer = { status: number; body: unknown }

function stubPosts(answer: Answer = { status: 202, body: dispatch() }) {
  const stub = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => Response.json(answer.body, { status: answer.status }))
  vi.stubGlobal('fetch', stub)
  return stub
}

function bodyOf(stub: ReturnType<typeof stubPosts>, call = 0): unknown {
  return JSON.parse(String(stub.mock.calls[call][1]?.body))
}

function setup(over: Partial<Parameters<typeof ReplyBox>[0]> = {}) {
  const props = { dispatch: dispatch(), source: 'reply' as const, ...over }
  render(
    <QueryClientProvider client={testQueryClient()}>
      <ReplyBox {...props} />
    </QueryClientProvider>,
  )
}

beforeEach(() => stubEventSource())

describe('ReplyBox', () => {
  it('posts text, engine, interrupt false and source with cmd+enter, then clears the box', async () => {
    const stub = stubPosts()
    setup()
    const box = screen.getByRole('textbox', { name: 'reply' })
    await userEvent.type(box, 'carry on')
    await userEvent.keyboard('{Meta>}{Enter}{/Meta}')
    expect(stub).toHaveBeenCalledWith('/api/dispatch/dsp1/reply', expect.objectContaining({ method: 'POST' }))
    expect(bodyOf(stub)).toEqual({ text: 'carry on', engine: 'claude', interrupt: false, source: 'reply' })
    await vi.waitFor(() => expect(box).toHaveValue(''))
  })

  it('plain enter adds a newline and sends nothing', async () => {
    const stub = stubPosts()
    setup()
    const box = screen.getByRole('textbox', { name: 'reply' })
    await userEvent.type(box, 'one{Enter}two')
    expect(box).toHaveValue('one\ntwo')
    expect(stub).not.toHaveBeenCalled()
  })

  it('sends with the button and the inbox source, and tells the caller', async () => {
    const stub = stubPosts()
    const onSent = vi.fn()
    setup({ source: 'inbox', onSent })
    await userEvent.type(screen.getByRole('textbox', { name: 'reply' }), 'yes')
    await userEvent.click(screen.getByRole('button', { name: '[cmd+enter] send' }))
    expect(bodyOf(stub)).toMatchObject({ text: 'yes', source: 'inbox', interrupt: false })
    await vi.waitFor(() => expect(onSent).toHaveBeenCalled())
  })

  it('does not send an empty reply', async () => {
    const stub = stubPosts()
    setup()
    expect(screen.getByRole('button', { name: '[cmd+enter] send' })).toBeDisabled()
    await userEvent.click(screen.getByRole('textbox', { name: 'reply' }))
    await userEvent.keyboard('{Meta>}{Enter}{/Meta}')
    expect(stub).not.toHaveBeenCalled()
  })

  it('posts interrupt true from Interrupt and send while running', async () => {
    const stub = stubPosts()
    setup()
    await userEvent.type(screen.getByRole('textbox', { name: 'reply' }), 'stop that')
    await userEvent.click(screen.getByRole('button', { name: 'Interrupt and send' }))
    expect(bodyOf(stub)).toMatchObject({ text: 'stop that', interrupt: true })
  })

  it('hides Interrupt and send when the work is idle', () => {
    setup({ dispatch: dispatch({ status: 'idle' }) })
    expect(screen.queryByRole('button', { name: 'Interrupt and send' })).not.toBeInTheDocument()
  })

  it('defaults the engine to the last run and offers claude and cursor', async () => {
    const stub = stubPosts()
    setup({ dispatch: dispatch({ runs: [dispatchRun(), dispatchRun({ n: 2, engine: 'cursor', sessionId: null })] }) })
    const select = screen.getByRole('combobox', { name: 'engine' })
    expect(select).toHaveValue('cursor')
    expect([...select.querySelectorAll('option')].map((option) => option.value)).toEqual(['claude', 'cursor'])
    await userEvent.type(screen.getByRole('textbox', { name: 'reply' }), 'hi')
    await userEvent.click(screen.getByRole('button', { name: '[cmd+enter] send' }))
    expect(bodyOf(stub)).toMatchObject({ engine: 'cursor' })
    await userEvent.selectOptions(select, 'claude')
    expect(select).toHaveValue('claude')
  })

  it('shows the server error and keeps the text', async () => {
    stubPosts({ status: 409, body: { error: 'reply in progress' } })
    setup()
    const box = screen.getByRole('textbox', { name: 'reply' })
    await userEvent.type(box, 'keep me')
    await userEvent.click(screen.getByRole('button', { name: '[cmd+enter] send' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('reply in progress')
    expect(box).toHaveValue('keep me')
    expect(box).toBeEnabled()
  })

  it('I1: a 502 keeps the text, shows the error and does not tell the caller', async () => {
    stubPosts({ status: 502, body: { error: 'could not stop' } })
    const onSent = vi.fn()
    setup({ onSent })
    const box = screen.getByRole('textbox', { name: 'reply' })
    await userEvent.type(box, 'keep me')
    await userEvent.click(screen.getByRole('button', { name: '[cmd+enter] send' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('could not stop')
    expect(box).toHaveValue('keep me')
    expect(onSent).not.toHaveBeenCalled()
  })

  it('is disabled while posting', async () => {
    let release: (response: Response) => void = () => {}
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { release = resolve })))
    setup()
    const box = screen.getByRole('textbox', { name: 'reply' })
    await userEvent.type(box, 'wait')
    await userEvent.click(screen.getByRole('button', { name: '[cmd+enter] send' }))
    expect(box).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Stop' })).toBeDisabled()
    release(Response.json(dispatch(), { status: 202 }))
    await vi.waitFor(() => expect(box).toBeEnabled())
  })

  it('posts to stop from the Stop button', async () => {
    const stub = stubPosts({ status: 200, body: dispatch({ status: 'stopped' }) })
    setup()
    await userEvent.click(screen.getByRole('button', { name: 'Stop' }))
    expect(stub).toHaveBeenCalledWith('/api/dispatch/dsp1/stop', expect.objectContaining({ method: 'POST' }))
  })

  it('puts focus back in the box after a send from the keyboard', async () => {
    stubPosts()
    setup()
    const box = screen.getByRole('textbox', { name: 'reply' })
    await userEvent.type(box, 'hello')
    await userEvent.keyboard('{Meta>}{Enter}{/Meta}')
    await vi.waitFor(() => expect(box).toHaveFocus())
  })

  it('sends a double cmd+enter once', async () => {
    const stub = stubPosts()
    setup()
    const box = screen.getByRole('textbox', { name: 'reply' })
    await userEvent.type(box, 'once')
    act(() => {
      fireEvent.keyDown(box, { key: 'Enter', metaKey: true })
      fireEvent.keyDown(box, { key: 'Enter', metaKey: true })
    })
    await vi.waitFor(() => expect(box).toHaveValue(''))
    expect(stub).toHaveBeenCalledTimes(1)
  })
})
