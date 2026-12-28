import { QueryClientProvider } from '@tanstack/react-query'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { stubFetch } from '../../test/fakes'
import { glossaryRender } from '../../test/fixtures'
import { testQueryClient } from '../../test/queryClient'
import { RenderPreview } from './RenderPreview'

function renderPreview(routes: Record<string, unknown>) {
  const fetchStub = stubFetch(routes)
  render(
    <QueryClientProvider client={testQueryClient()}>
      <RenderPreview />
    </QueryClientProvider>,
  )
  return fetchStub
}

const all = [glossaryRender({ repo: '.' }), glossaryRender({ repo: 'Backend/pipelines' }), glossaryRender({ repo: '' })]

describe('RenderPreview', () => {
  it('offers the repos of render/all, the root and outside by name, and shows the block of the first with its size', async () => {
    const fetchStub = renderPreview({ '/api/glossary/render/all': all, '/api/glossary/render?repo=workspace': glossaryRender({ block: 'the root block', bytes: 1234 }) })

    expect(await screen.findByText('the root block')).toBeInTheDocument()
    expect(screen.getByText('1,234 / 9,500')).toHaveAttribute('data-tone', 'ok')
    expect([...screen.getByRole('combobox').querySelectorAll('option')].map((option) => option.textContent)).toEqual(['workspace root', 'Backend/pipelines', 'outside'])
    expect(fetchStub).toHaveBeenCalledWith('/api/glossary/render?repo=workspace')
  })

  it('lists the rules of the repo, longest first, with their characters', async () => {
    renderPreview({
      '/api/glossary/render/all': all, '/api/glossary/render?repo=workspace': glossaryRender(),
      '/api/glossary/render/rules?repo=workspace': [{ slug: 'commit-messages', chars: 412 }, { slug: 'no-main', chars: 96 }],
    })
    const section = await screen.findByRole('region', { name: 'Rules by size' })
    expect(within(section).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['commit-messages412 chars', 'no-main96 chars'])
  })

  it('asks for a repo by its path, and for outside as outside', async () => {
    const fetchStub = renderPreview({
      '/api/glossary/render/all': all,
      '/api/glossary/render?repo=workspace': glossaryRender(),
      '/api/glossary/render?repo=Backend%2Fpipelines': glossaryRender({ block: 'pipelines block' }),
      '/api/glossary/render?repo=outside': glossaryRender({ block: 'outside block' }),
    })
    await screen.findByRole('combobox')
    await screen.findByText("# Meet's vocabulary")

    await userEvent.selectOptions(screen.getByRole('combobox'), 'Backend/pipelines')
    expect(await screen.findByText('pipelines block')).toBeInTheDocument()
    await userEvent.selectOptions(screen.getByRole('combobox'), 'outside')
    expect(await screen.findByText('outside block')).toBeInTheDocument()
    expect(fetchStub).toHaveBeenCalledWith('/api/glossary/render?repo=outside')
  })

  it('marks 8,000 bytes and more amber', async () => {
    renderPreview({ '/api/glossary/render/all': all, '/api/glossary/render?repo=workspace': glossaryRender({ bytes: 8000 }) })
    expect(await screen.findByText('8,000 / 9,500')).toHaveAttribute('data-tone', 'amber')
  })

  it('marks a block that was cut red and lists what was omitted', async () => {
    renderPreview({
      '/api/glossary/render/all': all,
      '/api/glossary/render?repo=workspace': glossaryRender({ bytes: 9490, overCap: true, omitted: ['replica', 'lane'] }),
    })
    expect(await screen.findByText('9,490 / 9,500')).toHaveAttribute('data-tone', 'red')
    expect(screen.getByRole('alert')).toHaveTextContent('Over the cap: 2 omitted: replica, lane')
  })
})
