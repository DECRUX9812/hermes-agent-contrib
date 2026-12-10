import { cleanup, render } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@hermes/plugin-sdk', async () => {
  const { en } = await import('@/i18n/en')
  const { relativeTime } = await import('@/lib/time')

  const MessageTextContent = ({ text }: { text: string }) => <div>{text}</div>

  return { ...await (await import('./group-test-utils')).pluginSdkMock({}), MessageTextContent, relativeTime, useI18n: () => ({ locale: 'en', t: en }),
    Button: (props: ComponentProps<'button'>) => <button {...props} />,
    Codicon: () => <span />, Tip: ({ children }: { children: ComponentProps<'div'>['children'] }) => <>{children}</> }
})
vi.mock('./canonical-group-labels', async () => {
  const { CANONICAL_GROUP_LOCALES } = await import('./canonical-group-locales')

  return { useCanonicalGroupLabels: () => ({ ...CANONICAL_GROUP_LOCALES.en, download: 'Download' }) }
})

import { CanonicalGroupHistory } from './canonical-group-history'
import { RoomMessage } from './group-room-ui'

afterEach(cleanup)

describe('RoomMessage lanes', () => {
  it('tints the first bubble in the speaker color and collapses continuations', () => {
    const { container } = render(<>
      <RoomMessage accent="#e11d48" author="Scout" avatar={<span>S</span>} handle="scout-h" timestampMs={1792152000000}>first</RoomMessage>
      <RoomMessage accent="#e11d48" author="Scout" avatar={<span>S</span>} grouped handle="scout-h" timestampMs={1792152001000}>second</RoomMessage>
      <RoomMessage accent="#2563eb" author="Builder" avatar={<span>B</span>} timestampMs={1792152002000}>third</RoomMessage>
      <RoomMessage author="You" isUser timestampMs={1792152003000}>mine one</RoomMessage>
      <RoomMessage author="You" grouped isUser timestampMs={1792152004000}>mine two</RoomMessage>
    </>)

    expect([...container.querySelectorAll('[data-room-lane]')].map(node => (node as HTMLElement).dataset.roomLane))
      .toEqual(['start', 'continuation', 'start', 'start', 'continuation'])

    const bubbles = [...container.querySelectorAll('[data-room-lane-bubble]')] as HTMLElement[]
    expect(bubbles).toHaveLength(3)
    expect(bubbles[0].style.background).toContain('#e11d48')
    expect(bubbles[0].style.background).toContain('color-mix')
    expect(bubbles[0].style.background).toContain('9%')
    expect(bubbles[0].style.borderLeftWidth).toBe('')
    expect(bubbles[2].style.background).toContain('#2563eb')

    // The repeated name/avatar stay in the DOM (screen readers, find-in-page)
    // but visually collapse into the lane above: no meta row on a continuation,
    // and the lane-start name wears the speaker's color.
    const names = [...container.querySelectorAll('[data-room-speaker-name]')] as HTMLElement[]
    expect(names).toHaveLength(3)
    expect(names[0].className).not.toContain('sr-only')
    expect(names[0].style.color).toContain('#e11d48')
    expect(names[0].style.color).toContain('color-mix')
    expect(names[1].className).toContain('sr-only')
    expect(container.querySelectorAll('[data-room-message-meta]')).toHaveLength(3)
    expect(container.querySelectorAll('[data-room-message="member"]')[1].firstElementChild?.className).toContain('invisible')
  })

  it('floats a continuation\'s actions over its bubble instead of reserving a meta row', () => {
    const { container } = render(<RoomMessage actions={<button type="button">act</button>} author="Scout" avatar={<span>S</span>} grouped>second</RoomMessage>)

    expect(container.querySelector('[data-room-message-meta]')).toBeNull()
    const actions = container.querySelector('[data-room-message-actions]') as HTMLElement
    expect(actions).toBeTruthy()
    expect(actions.className).toContain('absolute')
    expect(actions.textContent).toBe('act')
  })

  it('keeps a neutral contained bubble when the speaker has no lane color', () => {
    const { container } = render(<RoomMessage author="Scout" avatar={<span>S</span>}>bare</RoomMessage>)

    const bubble = container.querySelector('[data-room-lane-bubble]') as HTMLElement
    expect(bubble).toBeTruthy()
    expect(bubble.className).toContain('bg-(--ui-bg-secondary)')
    expect(bubble.style.background).toBe('')
    expect((container.querySelector('[data-room-speaker-name]') as HTMLElement).style.color).toBe('')
  })
})

describe('canonical group history lanes', () => {
  const binding = { connectionId: 'local', profile: 'reviewer', roomId: 'room-one' }
  const members = [
    { member_id: 'scout', profile: 'scout', handle: 'scout', display_name: 'Scout' },
    { member_id: 'builder', profile: 'builder', handle: 'builder', display_name: 'Builder' }
  ]

  it('groups only consecutive same-speaker messages; any other row opens a new lane', () => {
    const events = [
      { seq: 1, kind: 'message.member', actor: { kind: 'member', id: 'scout' }, payload: { text: 'one' } },
      { seq: 2, kind: 'message.member', actor: { kind: 'member', id: 'scout' }, payload: { text: 'two' } },
      { seq: 3, kind: 'message.member', actor: { kind: 'member', id: 'builder' }, payload: { text: 'three' } },
      { seq: 4, kind: 'message.user', actor: { kind: 'user', id: 'uid:1' }, payload: { text: 'mine' } },
      { seq: 5, kind: 'message.user', actor: { kind: 'user', id: 'uid:1' }, payload: { text: 'mine again' } },
      { seq: 6, kind: 'message.member', actor: { kind: 'member', id: 'scout' }, payload: { text: 'back' } },
      { seq: 7, kind: 'turn.failed', payload: { member_id: 'scout', error: 'boom' } },
      { seq: 8, kind: 'message.member', actor: { kind: 'member', id: 'scout' }, payload: { text: 'after the failure' } }
    ]

    const { container } = render(<CanonicalGroupHistory
      accentFor={name => name === 'scout' ? '#e11d48' : '#2563eb'}
      avatarFor={name => <span data-face={name} />}
      binding={binding} events={events} members={members} />)

    expect([...container.querySelectorAll('[data-room-message]')].map(node => (node as HTMLElement).dataset.roomLane))
      .toEqual(['start', 'continuation', 'start', 'start', 'continuation', 'start', 'start'])
    expect([...container.querySelectorAll('[data-room-message]')].map(node => node.getAttribute('data-room-message')))
      .toEqual(['member', 'member', 'member', 'user', 'user', 'member', 'member'])

    const bubbles = [...container.querySelectorAll('[data-room-lane-bubble]')] as HTMLElement[]
    expect(bubbles[0].style.background).toContain('#e11d48')
    expect(bubbles[2].style.background).toContain('#2563eb')
  })

  it('ignores invisible lifecycle events between a speaker\'s messages, but a rendered row breaks the lane', () => {
    const events = [
      { seq: 1, kind: 'message.member', actor: { kind: 'member', id: 'scout' }, payload: { text: 'one' } },
      { seq: 2, kind: 'turn.settled', actor: { kind: 'gateway', id: 'owner' }, payload: {} },
      { seq: 3, kind: 'message.member', actor: { kind: 'member', id: 'scout' }, payload: { text: 'two' } },
      { seq: 4, kind: 'room.members_changed', payload: { previous_members: [], members: [] } },
      { seq: 5, kind: 'message.member', actor: { kind: 'member', id: 'scout' }, payload: { text: 'three' } }
    ]

    const { container } = render(<CanonicalGroupHistory binding={binding} events={events} members={members} />)

    expect([...container.querySelectorAll('[data-room-lane]')].map(node => (node as HTMLElement).dataset.roomLane))
      .toEqual(['start', 'continuation', 'start'])
  })

  it('does not merge two speakers who share a thread break', () => {
    const events = [
      { seq: 1, kind: 'message.member', actor: { kind: 'member', id: 'scout' }, payload: { text: 'one', thread_id: 't1' } },
      { seq: 2, kind: 'message.member', actor: { kind: 'member', id: 'scout' }, payload: { text: 'two', thread_id: 't2' } }
    ]

    const { container } = render(<CanonicalGroupHistory binding={binding} events={events} members={members} />)

    expect([...container.querySelectorAll('[data-room-lane]')].map(node => (node as HTMLElement).dataset.roomLane))
      .toEqual(['start', 'start'])
  })
})
