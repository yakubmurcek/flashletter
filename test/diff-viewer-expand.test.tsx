import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'
import { DiffViewer } from '@/components/diff-viewer'
import type { EmailVersion } from '@/lib/types'

afterEach(() => {
  cleanup()
})

const version = (content: string): EmailVersion => ({
  id: content.length.toString(),
  emailId: 1,
  subject: 'Same subject',
  content,
  timestamp: 0,
  changesSummary: '',
})

// 20 unchanged lines, then one edit: lines 1-3 and 18-20 stay visible as context,
// lines 4-17 (14 lines) fold away.
const shared = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`)
const oldVersion = version([...shared, 'old ending'].join('\n'))
const newVersion = version([...shared, 'new ending'].join('\n'))

const hiddenLines = Array.from({ length: 14 }, (_, i) => `line ${i + 4}`)

describe('<DiffViewer /> unchanged-line folds', () => {
  it('shows exactly the hidden lines when expanded and hides them again', () => {
    render(
      <DiffViewer
        oldVersion={oldVersion}
        newVersion={newVersion}
      />,
    )

    for (const text of hiddenLines) expect(screen.queryByText(text)).toBeNull()
    screen.getByText('line 3')
    screen.getByText('line 18')

    fireEvent.click(screen.getByRole('button', { name: /show 14 unchanged lines/i }))

    for (const text of hiddenLines) screen.getByText(text)
    for (const text of shared) expect(screen.getAllByText(text)).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: /hide 14 unchanged lines/i }))

    for (const text of hiddenLines) expect(screen.queryByText(text)).toBeNull()
    screen.getByText('line 3')
  })
})
