import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { $customMcpIcons, setCustomMcpIcon } from '../../../store/custom-mcp-icons'
import { TurnWorkSummary } from '../thread/turn-work-fold'

import { McpServerIcon } from './mcp-tool-icon'

afterEach(() => {
  cleanup()
  $customMcpIcons.set({})
})

describe('TurnWorkSummary (inline Activity Log header)', () => {
  it('renders stage pills, failure badge, and toggles aria-expanded', () => {
    const onToggle = vi.fn()
    const { getByRole, getByText } = render(
      <TurnWorkSummary
        durationS={12}
        onToggle={onToggle}
        open={false}
        overview={{
          failedCount: 1,
          pills: [
            { count: 3, label: '3 read', stage: 'explore' },
            { count: 2, label: '2 edited', stage: 'edit' },
            { count: 1, label: '1 memory', stage: 'memory' }
          ],
          totalTools: 6
        }}
        userDevice={false}
      />
    )

    const toggle = getByRole('button')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(getByText('Worked for 12s')).toBeTruthy()
    expect(getByText('3 read')).toBeTruthy()
    expect(getByText('2 edited')).toBeTruthy()
    expect(getByText('1 memory')).toBeTruthy()
    expect(getByText('1 failed')).toBeTruthy()

    fireEvent.click(toggle)
    expect(onToggle).toHaveBeenCalledTimes(1)
  })
})

describe('McpServerIcon', () => {
  it('renders custom emoji override when set in store', () => {
    setCustomMcpIcon('my-mcp', { kind: 'emoji', value: '⚡' })

    const { getByText } = render(
      <McpServerIcon identity={{ displayName: 'My MCP', kind: 'mcp', server: 'my-mcp' }} />
    )

    expect(getByText('⚡')).toBeTruthy()
  })

  it('renders fallback monogram for unknown MCP server without custom icon', () => {
    const { getByText } = render(
      <McpServerIcon identity={{ displayName: 'Acme Corp', kind: 'mcp', server: 'acme-corp' }} />
    )

    expect(getByText('A')).toBeTruthy()
  })
})
