import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { AutopilotCard } from '@taskmaster/shared'
import { MemoryRouter, Route, Routes } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { NOW } from '../../test/fixtures'
import { autopilotRun } from '../../test/autopilotRun'
import { GateCard } from './GateCard'

function setup(card: Partial<AutopilotCard>, onAnswer = vi.fn().mockResolvedValue(undefined)) {
  render(
    <MemoryRouter>
      <Routes>
        <Route path="/" element={<GateCard run={autopilotRun(card)} now={NOW} onAnswer={onAnswer} />} />
        <Route path="/dispatch/:id" element={<p>dispatch page</p>} />
      </Routes>
    </MemoryRouter>,
  )
  return onAnswer
}

describe('GateCard', () => {
  it('held: shows the ship text and Release', async () => {
    const onAnswer = setup({ kind: 'held', text: '**All** green' })
    expect(screen.getByRole('link', { name: /AS-657/ })).toHaveAttribute('href', '/tickets/AS-657')
    expect(screen.getByText('Held before push')).toBeInTheDocument()
    expect(screen.getByText('All')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Release' }))
    expect(onAnswer).toHaveBeenCalledWith({ action: 'release' })
  })

  it('held: Send back needs a note', async () => {
    const onAnswer = setup({ kind: 'held' })
    await userEvent.click(screen.getByRole('button', { name: 'Send back' }))
    const send = screen.getByRole('button', { name: 'Send' })
    expect(send).toBeDisabled()
    await userEvent.type(screen.getByRole('textbox'), 'fix the test')
    await userEvent.click(send)
    expect(onAnswer).toHaveBeenCalledWith({ action: 'sendBack', note: 'fix the test' })
  })

  it('held: Take over answers then opens the build chat', async () => {
    const onAnswer = setup({ kind: 'held' })
    await userEvent.click(screen.getByRole('button', { name: 'Take over' }))
    expect(onAnswer).toHaveBeenCalledWith({ action: 'takeOver' })
    expect(await screen.findByText('dispatch page')).toBeInTheDocument()
  })

  it('yourCall: Fix the ticked sends the ticked criteria and findings', async () => {
    const onAnswer = setup({
      kind: 'yourCall', criteria: [{ met: true, text: 'works' }, { met: false, text: 'logs it' }], findings: ['null deref', 'typo'],
    })
    expect(screen.getByText('Success criteria')).toBeInTheDocument()
    expect(screen.getByText('Code review findings')).toBeInTheDocument()
    expect(screen.getAllByRole('checkbox')).toHaveLength(3)
    const fix = screen.getByRole('button', { name: 'Fix the ticked' })
    expect(fix).toBeDisabled()
    await userEvent.click(screen.getByRole('checkbox', { name: /logs it/ }))
    await userEvent.click(screen.getByRole('checkbox', { name: /typo/ }))
    await userEvent.click(fix)
    expect(onAnswer).toHaveBeenCalledWith({ action: 'fix', picked: ['logs it', 'typo'] })
  })

  it('yourCall: Fix none, no findings, terminal link', async () => {
    const onAnswer = setup({ kind: 'yourCall', criteria: [{ met: true, text: 'works' }] })
    expect(screen.getByText('No findings')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open the terminal' })).toHaveAttribute('href', '/dispatch/dsp-build')
    await userEvent.click(screen.getByRole('button', { name: 'Fix none' }))
    expect(onAnswer).toHaveBeenCalledWith({ action: 'fixNone' })
  })

  it('yourCall with no criteria: the reason and Run the check again', async () => {
    const onAnswer = setup({ kind: 'yourCall', criteria: null, reason: 'the check did not finish' })
    expect(screen.getByText('the check did not finish')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Run the check again' }))
    expect(onAnswer).toHaveBeenCalledWith({ action: 'rerunCriteria' })
  })

  it('needsYou: reply, Take off autopilot', async () => {
    const onAnswer = setup({ kind: 'needsYou', reason: 'waiting on a permission', text: 'blocked on x' })
    expect(screen.getByText('waiting on a permission')).toBeInTheDocument()
    await userEvent.type(screen.getByRole('textbox'), 'go ahead')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(onAnswer).toHaveBeenCalledWith({ action: 'reply', text: 'go ahead' })
    await userEvent.click(screen.getByRole('button', { name: 'Take off autopilot' }))
    expect(onAnswer).toHaveBeenCalledWith({ action: 'takeOff' })
  })

  it('finished: Done dismisses', async () => {
    const onAnswer = setup({ kind: 'finished', text: 'all shipped' })
    expect(screen.getByText('all shipped')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(onAnswer).toHaveBeenCalledWith({ action: 'dismiss' })
  })

  it('a rejected answer shows the error and keeps the card', async () => {
    setup({ kind: 'finished' }, vi.fn().mockRejectedValue(Object.assign(new Error('does not fit the card'), { status: 409 })))
    await userEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(await screen.findByText('does not fit the card')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Done' })).toBeEnabled()
  })

  it('shows no countdown', () => {
    setup({ kind: 'held' })
    expect(screen.queryByText(/expires|left|countdown/i)).not.toBeInTheDocument()
  })
})
