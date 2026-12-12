import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

vi.mock('@/lib/hooks/use-plan', () => ({
  usePlan: () => ({ plan: 'free', maxEmails: 5 }),
}))

import { CampaignConfigPanel } from '@/components/editor/campaign-config-panel'
import { DurationSlider } from '@/components/campaign/duration-slider'
import { Slider } from '@/components/ui/slider'

// Radix measures the thumb with ResizeObserver, which jsdom does not ship.
beforeAll(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
})

afterEach(cleanup)

describe('slider accessible name', () => {
  it('names the editor Length slider for screen readers', () => {
    render(
      <CampaignConfigPanel
        config={{ campaignType: 'launch', tone: 'professional', days: 3 }}
        onConfigChange={vi.fn()}
        onRegenerate={vi.fn()}
        isStreaming={false}
        streamedCount={0}
        totalExpected={null}
        defaultOpen
      />,
    )

    const slider = screen.getByRole('slider', { name: 'Length' })
    expect(slider.getAttribute('aria-valuenow')).toBe('3')
  })

  it('names the create-page slider after its visible label', () => {
    render(
      <DurationSlider
        value={[4]}
        onChange={vi.fn()}
      />,
    )

    expect(screen.getByRole('slider', { name: 'Number of emails' })).toBeTruthy()
  })

  it('puts the name on the thumb, not on the unnamed root', () => {
    const { container } = render(
      <Slider
        aria-label="Volume"
        value={[10]}
      />,
    )

    expect(screen.getByRole('slider', { name: 'Volume' })).toBeTruthy()
    expect(container.querySelector('[data-slot="slider"]')?.hasAttribute('aria-label')).toBe(false)
  })

  it('keeps the default thumb names of an unnamed range slider', () => {
    render(<Slider value={[10, 50]} />)

    expect(screen.getByRole('slider', { name: 'Minimum' })).toBeTruthy()
    expect(screen.getByRole('slider', { name: 'Maximum' })).toBeTruthy()
  })
})
