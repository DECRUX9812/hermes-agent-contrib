import { describe, expect, it, vi } from 'vitest'

vi.mock('@hermes/plugin-sdk', async () => ({ ...(await (await import('./group-test-utils')).pluginSdkMock({})) }))

import { scanUserTags, textTagsUser } from './group-mentions'
import type { UserTagScanEvent } from './group-mentions'

describe('textTagsUser', () => {
  it('recognizes the tags a bot uses to address the human', () => {
    expect(textTagsUser('@user please take a look')).toBe(true)
    expect(textTagsUser('done — @USER, your call')).toBe(true)
    expect(textTagsUser('ping @you when it lands')).toBe(true)
  })

  it('recognizes the human by their display name and localized label', () => {
    expect(textTagsUser('@Morgan please take a look', ['Morgan Patel'])).toBe(true)
    expect(textTagsUser('@morgan please', ['Morgan'])).toBe(true)
    expect(textTagsUser('@Vous regardez', ['Vous'])).toBe(true)
    // Without the name supplied, a bare name is prose, not a tag.
    expect(textTagsUser('@Morgan please take a look')).toBe(false)
  })

  it('ignores ordinary prose and longer handles', () => {
    expect(textTagsUser('thank you both')).toBe(false)
    expect(textTagsUser('@username is someone else entirely')).toBe(false)
    expect(textTagsUser('mail user@example.com instead')).toBe(false)
    expect(textTagsUser('ops@user.example is an address, not a tag')).toBe(false)
    expect(textTagsUser('')).toBe(false)
    expect(textTagsUser(undefined)).toBe(false)
    expect(textTagsUser(null)).toBe(false)
  })
})

const member = (seq: number, text: string): UserTagScanEvent => ({
  actor: { display_name: 'Scout', id: 'scout', kind: 'member' },
  kind: 'message.member',
  payload: { text },
  seq
})

describe('scanUserTags', () => {
  it('returns only new member tags and accounts for every event', () => {
    const events = [
      member(1, 'plain update'),
      member(2, '@user judgement call needed'),
      { actor: { kind: 'user' }, kind: 'message.user', payload: { text: '@user speaking to myself' }, seq: 3 },
      member(4, 'nothing to see'),
      { actor: { kind: 'member', id: 'builder' }, kind: 'turn.settled', payload: { text: '@user in a lifecycle payload' }, seq: 5 }
    ]

    const first = scanUserTags(events, new Set([1]))
    expect(first.tags.map(tag => tag.seq)).toEqual([2])
    expect([...first.seen].sort()).toEqual([1, 2, 3, 4, 5])

    // Re-scanning the same batch (a re-render or a replay) never re-alerts.
    expect(scanUserTags(events, first.seen).tags).toEqual([])

    // History seeded before watching stays silent, however old the tag is.
    expect(scanUserTags(events, new Set(events.map(event => event.seq))).tags).toEqual([])
  })

  it('scans tag the human by a supplied display name', () => {
    const events = [member(7, '@Morgan, your call when ready')]

    expect(scanUserTags(events, new Set(), ['Morgan Patel']).tags.map(tag => tag.seq)).toEqual([7])
    expect(scanUserTags(events, new Set()).tags).toEqual([])
  })

  it('reads the content field when text is absent', () => {
    const events = [{ actor: { kind: 'member', id: 'scout' }, kind: 'message', payload: { content: '@you have the result' }, seq: 9 }]

    expect(scanUserTags(events, new Set()).tags.map(tag => tag.seq)).toEqual([9])
  })
})
