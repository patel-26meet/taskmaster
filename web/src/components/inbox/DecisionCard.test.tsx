import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { NOW, decisionRequest, inboxItem } from '../../test/fixtures'
import { DecisionCard } from './DecisionCard'

function setup(item = inboxItem(), onAnswer = vi.fn().mockResolvedValue(undefined)) {
  const onRelease = vi.fn().mockResolvedValue(undefined)
  const onGone = vi.fn()
  render(
    <MemoryRouter>
      <DecisionCard item={item} now={NOW} onAnswer={onAnswer} onRelease={onRelease} onGone={onGone} highlighted={false} />
    </MemoryRouter>,
  )
  return { onAnswer, onRelease, onGone }
}

const question = (over: Record<string, unknown> = {}) => ({
  question: 'Which db?',
  header: 'DB',
  multiSelect: false,
  options: [{ label: 'Postgres', description: 'sql' }, { label: 'Redis', description: 'kv' }],
  ...over,
})
const asking = (input: unknown) => inboxItem({ kind: 'question', decision: decisionRequest({ kind: 'question', toolName: 'AskUserQuestion', input }) })

describe('DecisionCard', () => {
  it('gives the question options a pointer and a hover, and keeps the picked one a green fill', async () => {
    setup(asking({ questions: [question()] }))
    const redis = screen.getByRole('button', { name: /Redis/ })
    expect(redis).toHaveClass('cursor-pointer', 'hover:border-term-fg2', 'hover:bg-term-panel', 'hover:text-term-fg', 'duration-120', 'ease-out')
    await userEvent.click(redis)
    expect(redis).toHaveClass('bg-term-green')
    expect(redis).not.toHaveClass('hover:bg-term-panel')
  })

  it('keeps a long option inside the card: full width, wrapped, left-aligned', () => {
    setup(asking({ questions: [question({ options: [{ label: 'Session, answer on session page', description: 'x'.repeat(200) }] })] }))
    const option = screen.getByRole('button', { name: /Session, answer/ })
    expect(option).toHaveClass('w-full', 'max-w-full', 'min-w-0', 'whitespace-normal', '[overflow-wrap:anywhere]', 'text-left')
    expect(option).not.toHaveClass('break-words')
    expect(screen.getByText('x'.repeat(200))).toHaveClass('w-full')
    expect(screen.getByText('x'.repeat(200))).not.toHaveClass('break-words')
  })

  it('shows the session, repo, agent, age, tool, command and time left', () => {
    setup(inboxItem({ agentType: 'general-purpose', decision: decisionRequest({ agentType: 'general-purpose' }) }))

    expect(screen.getByText('storefront-server-e7')).toBeInTheDocument()
    expect(screen.getByText('Backend/storefront-server')).toBeInTheDocument()
    expect(screen.getByText('general-purpose')).toBeInTheDocument()
    expect(screen.getByText('1 m ago')).toBeInTheDocument()
    expect(screen.getByText('Bash')).toBeInTheDocument()
    expect(screen.getByText('npm test')).toBeInTheDocument()
    expect(screen.getByText(/9 m 0 s left/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '[t] go to terminal' })).toBeInTheDocument()
  })

  it('shows the file path and a diff-sized preview for an Edit', () => {
    setup(inboxItem({ decision: decisionRequest({ toolName: 'Edit', input: { file_path: '/a/b.ts', old_string: 'let a', new_string: 'const a' } }) }))

    expect(screen.getByText('/a/b.ts')).toBeInTheDocument()
    expect(screen.getByText('- let a')).toBeInTheDocument()
    expect(screen.getByText('+ const a')).toBeInTheDocument()
  })

  it('allows with one click', async () => {
    const { onAnswer } = setup()
    await userEvent.click(screen.getByRole('button', { name: '[y] allow' }))
    expect(onAnswer).toHaveBeenCalledWith('d1', { kind: 'permission', behavior: 'allow' })
  })

  it('keeps Deny disabled until a reason is typed, then sends it', async () => {
    const { onAnswer } = setup()
    expect(screen.getByRole('button', { name: '[n] deny' })).toBeDisabled()
    await userEvent.type(screen.getByLabelText('Reason'), 'not now')
    await userEvent.click(screen.getByRole('button', { name: '[n] deny' }))
    expect(onAnswer).toHaveBeenCalledWith('d1', { kind: 'permission', behavior: 'deny', message: 'not now' })
  })

  it('hands the decision back with Answer in terminal', async () => {
    const { onRelease } = setup()
    await userEvent.click(screen.getByRole('button', { name: 'Answer in terminal' }))
    expect(onRelease).toHaveBeenCalledWith('d1')
  })

  it('answers a question with the label, and an Other text in its place', async () => {
    const { onAnswer } = setup(asking({ questions: [question()] }))
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    await userEvent.click(screen.getByRole('button', { name: /Redis/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(onAnswer).toHaveBeenCalledWith('d1', { kind: 'question', answers: { 'Which db?': 'Redis' } })
  })

  it('joins a multi-select with a comma and a space', async () => {
    const { onAnswer } = setup(asking({ questions: [question({ multiSelect: true })] }))
    await userEvent.click(screen.getByRole('button', { name: /Postgres/ }))
    await userEvent.click(screen.getByRole('button', { name: /Redis/ }))
    await userEvent.type(screen.getByLabelText('Other'), 'Mongo')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(onAnswer).toHaveBeenCalledWith('d1', { kind: 'question', answers: { 'Which db?': 'Postgres, Redis, Mongo' } })
  })

  const plan = inboxItem({ kind: 'plan', decision: decisionRequest({ kind: 'plan', toolName: 'ExitPlanMode', input: { plan: '# Plan\n\n- step one' } }) })

  it('renders a plan as Markdown and approves it', async () => {
    const { onAnswer } = setup(plan)
    expect(screen.getByRole('heading', { name: 'Plan' })).toBeInTheDocument()
    expect(screen.getByText('step one')).toBeInTheDocument()
    expect(screen.getByText(/continues with edits auto-accepted/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: '[y] approve' }))
    expect(onAnswer).toHaveBeenCalledWith('d1', { kind: 'plan', approve: true })
  })

  it('renders numbered steps of a plan as an ordered list', () => {
    setup(inboxItem({ kind: 'plan', decision: decisionRequest({ kind: 'plan', toolName: 'ExitPlanMode', input: { plan: '1. first\n2. second' } }) }))
    expect(screen.getByRole('list').tagName).toBe('OL')
  })

  it('rejects a plan only with feedback', async () => {
    const { onAnswer } = setup(plan)
    expect(screen.getByRole('button', { name: '[n] reject' })).toBeDisabled()
    await userEvent.type(screen.getByLabelText('Feedback'), 'split it')
    await userEvent.click(screen.getByRole('button', { name: '[n] reject' }))
    expect(onAnswer).toHaveBeenCalledWith('d1', { kind: 'plan', approve: false, feedback: 'split it' })
  })

  it('says "answered elsewhere" on a 409 and lets the card go', async () => {
    const onAnswer = vi.fn().mockRejectedValue(Object.assign(new Error('answered elsewhere'), { status: 409 }))
    const { onGone } = setup(inboxItem(), onAnswer)
    await userEvent.click(screen.getByRole('button', { name: '[y] allow' }))
    expect(await screen.findByText('answered elsewhere')).toBeInTheDocument()
    await vi.waitFor(() => expect(onGone).toHaveBeenCalled(), { timeout: 3000 })
  })
})
