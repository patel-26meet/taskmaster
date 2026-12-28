import type { SubagentSummary } from '@taskmaster/shared'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { NOW, subagent, tokens } from '../test/fixtures'
import { SubagentTree } from './SubagentTree'

function renderTree(...subagents: Partial<SubagentSummary>[]) {
  return render(<SubagentTree subagents={subagents.map((over) => subagent(over))} now={NOW} />)
}

describe('SubagentTree', () => {
  it('shows one row per subagent with its type, description and status', () => {
    renderTree(
      { toolUseId: 't1', type: 'general-purpose', description: 'Implement Task 1: repo scaffold', status: 'done' },
      { toolUseId: 't2', type: 'Explore', description: 'Scout transcript row shapes', status: 'running', finishedAt: null },
    )

    const rows = screen.getAllByRole('listitem')
    expect(rows).toHaveLength(2)
    expect(within(rows[0]).getByText('general-purpose')).toBeInTheDocument()
    expect(within(rows[0]).getByText('Implement Task 1: repo scaffold')).toBeInTheDocument()
    expect(within(rows[0]).getByText('done')).toBeInTheDocument()
    expect(within(rows[1]).getByText('Explore')).toBeInTheDocument()
    expect(within(rows[1]).getByText('Scout transcript row shapes')).toBeInTheDocument()
    expect(within(rows[1]).getByText('running')).toBeInTheDocument()
  })

  it('shows how long a finished subagent ran, from its start to its finish', () => {
    renderTree({ status: 'done', startedAt: NOW - 90_000, finishedAt: NOW - 64_300 })

    expect(screen.getByText('25 s')).toBeInTheDocument()
  })

  it('shows how long a running subagent has run, from its start to now', () => {
    renderTree({ status: 'running', startedAt: NOW - 192_000, finishedAt: null })

    expect(screen.getByText('3 m 12 s')).toBeInTheDocument()
  })

  it('shows no duration for a subagent that is not running and has no finish time', () => {
    renderTree({ status: 'unknown', startedAt: NOW - 192_000, finishedAt: null }, { toolUseId: 't2', status: 'done', startedAt: NOW - 192_000, finishedAt: null })

    expect(screen.queryByText(/^\d+ (s|m|h)\b/)).not.toBeInTheDocument()
  })

  it('shows the exact model id and the effort of each subagent', () => {
    renderTree(
      { toolUseId: 't1', model: 'claude-haiku-4-5-20251001', effort: 'low' },
      { toolUseId: 't2', model: 'claude-opus-5-5', effort: null },
    )

    expect(screen.getByText('claude-haiku-4-5-20251001 · low')).toBeInTheDocument()
    expect(screen.getByText('claude-opus-5-5')).toBeInTheDocument()
  })

  it('says model unknown when a subagent has no model', () => {
    renderTree({ model: null, effort: null })

    expect(screen.getByText('model unknown')).toBeInTheDocument()
  })

  it('shows the context of a subagent against its window', () => {
    renderTree({ tokens: tokens({ context: 98_000, windowSize: 1_000_000, windowSource: 'model' }) })

    expect(screen.getByText('98k / 1,000k (10%)')).toBeInTheDocument()
    expect(screen.queryByText('default window')).not.toBeInTheDocument()
  })

  it('marks a subagent window that comes from the config default', async () => {
    const user = userEvent.setup()
    renderTree({ tokens: tokens({ context: 98_000, windowSize: 200_000, windowSource: 'default' }) })

    expect(screen.getByText('98k / 200k (49%)')).toBeInTheDocument()
    await user.hover(screen.getByText('default window'))
    expect(await screen.findByRole('tooltip')).toHaveTextContent("window size comes from the config default, not from this model's entry")
  })

  it.each([null, 0])('shows only the context of a subagent, and no marker, when its window size is %s', (windowSize) => {
    renderTree({ tokens: tokens({ context: 98_000, windowSize, windowSource: 'default' }) })

    expect(screen.getByText('98k')).toBeInTheDocument()
    expect(screen.queryByText('default window')).not.toBeInTheDocument()
  })

  it('shows no context for a subagent that has none yet', () => {
    renderTree({ tokens: null })

    expect(screen.queryByText(/\d+k? \/ /)).not.toBeInTheDocument()
  })

  it('shows what a subagent is doing when it has an activity line', () => {
    renderTree({ status: 'running', finishedAt: null, activity: 'Running Bash: npm test' })

    expect(screen.getByText('Running Bash: npm test')).toBeInTheDocument()
  })

  it('shows no activity line for a subagent that is done, whatever its last activity was', () => {
    renderTree({ status: 'done', activity: 'Running SubagentHandback' })

    expect(screen.queryByText('Running SubagentHandback')).not.toBeInTheDocument()
  })

  it('shows a subagent that has no description yet', () => {
    renderTree({ type: 'Explore', description: '' })

    expect(screen.getByText('Explore')).toBeInTheDocument()
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
  })

  describe('opening a transcript', () => {
    it('has no button for a transcript when it is not given a way to open one', () => {
      renderTree({ transcriptPath: '/home/meet/.claude/projects/p/s/subagents/agent-a0b1c2.jsonl' })

      expect(screen.queryByRole('button')).not.toBeInTheDocument()
    })

    it('has a button for the transcript of a subagent that has a transcript path', () => {
      render(
        <SubagentTree
          subagents={[subagent({ type: 'general-purpose', description: 'Implement Task 1: repo scaffold', agentId: 'a0b1c2', transcriptPath: '/t/agent-a0b1c2.jsonl' })]}
          now={NOW}
          onOpen={() => {}}
        />,
      )

      expect(screen.getByRole('button', { name: 'Transcript of general-purpose: Implement Task 1: repo scaffold' })).toBeInTheDocument()
    })

    it('has no button for a subagent without a transcript path, nor for one the server could not find by its id', () => {
      render(
        <SubagentTree
          subagents={[
            subagent({ toolUseId: 't1', transcriptPath: null }),
            subagent({ toolUseId: 't2', agentId: null, transcriptPath: '/t/agent-x.jsonl' }),
          ]}
          now={NOW}
          onOpen={() => {}}
        />,
      )

      expect(screen.queryByRole('button')).not.toBeInTheDocument()
    })

    it('names the button after the type alone when the subagent has no description', () => {
      render(<SubagentTree subagents={[subagent({ type: 'Explore', description: '', transcriptPath: '/t/agent-a0b1c2.jsonl' })]} now={NOW} onOpen={() => {}} />)

      expect(screen.getByRole('button', { name: 'Transcript of Explore' })).toBeInTheDocument()
    })

    it('hands the subagent to onOpen when its button is clicked', async () => {
      const user = userEvent.setup()
      const onOpen = vi.fn()
      render(
        <SubagentTree
          subagents={[
            subagent({ toolUseId: 't1', description: 'First', agentId: 'a1', transcriptPath: '/t/agent-a1.jsonl' }),
            subagent({ toolUseId: 't2', description: 'Second', agentId: 'a2', transcriptPath: '/t/agent-a2.jsonl' }),
          ]}
          now={NOW}
          onOpen={onOpen}
        />,
      )

      const button = screen.getByRole('button', { name: /Second/ })
      await user.click(button)

      expect(onOpen).toHaveBeenCalledTimes(1)
      // with the button, so that whatever opens something can give the focus back to it
      expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ toolUseId: 't2', agentId: 'a2' }), button)
    })
  })
})
