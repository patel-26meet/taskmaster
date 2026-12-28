import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { Button } from './button'
import { Input } from './input'
import { Tabs, TabsList, TabsTrigger } from './tabs'
import { Textarea } from './textarea'

describe('keyboard focus', () => {
  it('leaves the global blue outline in place on every control', () => {
    render(
      <>
        <Button>go</Button>
        <Input aria-label="i" />
        <Textarea aria-label="t" />
        <Tabs defaultValue="a">
          <TabsList>
            <TabsTrigger value="a">a</TabsTrigger>
          </TabsList>
        </Tabs>
      </>,
    )
    for (const el of [screen.getByRole('button', { name: 'go' }), screen.getByLabelText('i'), screen.getByLabelText('t'), screen.getByRole('tab')]) {
      expect(el.className).not.toContain('outline-none')
    }
  })
})
