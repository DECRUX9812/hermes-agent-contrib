/**
 * "@user" tags in group rooms: a member addressing the human by tag (the room
 * convention both drivers' prompts teach) badges the group as needs-you and,
 * the first time until seen, toasts — unless that room is already on screen.
 * Detection is pure and shared; the canonical room's hook below feeds it each
 * new batch of gateway events, the legacy room's append path calls it directly.
 */

import { host } from '@hermes/plugin-sdk'
import { useEffect, useRef, useState } from 'react'

import { canonicalGroupKey } from './canonical-group-registry'
import type { CanonicalGroupBinding, CanonicalRoomMember } from './canonical-groups'
import { $groupNeedsYou } from './group-chat'
import { botsText } from './i18n'

/** A member addressing the human tags them `@user` (the prompts' convention);
 *  `@you` and the human's own display name are the same tag in the forms an
 *  unbriefed bot reaches for — all three ping, and all three render as a
 *  mention (see group-mention-text). Extra names are reduced to their first
 *  word, slugged, so `Ritesh Patel` tags as `@Ritesh`. */
export function textTagsUser(text: string | null | undefined, extraNames: readonly (null | string | undefined)[] = []): boolean {
  const forms = new Set(['user', 'you'])

  for (const name of extraNames) {
    const form = (name || '').trim().split(/\s+/)[0]?.toLowerCase().replace(/[^a-z0-9._-]/g, '').replace(/\./g, '\\.')

    if (form) {forms.add(form)}
  }

  return new RegExp(`(?:^|[^a-z0-9._@])@(?:${[...forms].join('|')})\\b`, 'i').test(text || '')
}

/** The toast for a fresh tag: who tagged you and where, in their lane color,
 *  with an Open action when the caller can route to the room. One toast per
 *  group at a time (the id replaces), so a burst of tags does not stack. */
export function notifyUserTagged({ accent, author, group, onOpen }: {
  accent?: string; author: string; group: string; onOpen?: () => void
}) {
  host.notify?.({
    accentColor: accent,
    action: onOpen ? { label: botsText().group.openGroup, onClick: onOpen } : undefined,
    durationMs: 8000,
    icon: 'bell',
    id: `group-user-tag:${group}`,
    kind: 'info',
    message: botsText().group.taggedYou(author, group)
  })
}

function setGroupNeedsYou(keys: readonly (null | string | undefined)[], value: boolean) {
  const next = { ...$groupNeedsYou.get() }

  for (const key of keys) {
    if (key) {next[key] = value}
  }

  $groupNeedsYou.set(next)
}

/** One gateway log event as the tag scan sees it (structural, so this module
 *  stays free of the history renderer's import chain). */
export interface UserTagScanEvent {
  actor?: { display_name?: string; id?: string; kind?: string }
  kind: string
  payload: { content?: string; text?: string }
  seq: number
}

/** The member events in this batch that tag the user and were not already
 *  accounted for in `seen`, plus the next seen set (every event accounted,
 *  tagged or not, so history replay and re-renders never re-alert). */
export function scanUserTags<T extends UserTagScanEvent>(events: readonly T[], seen: ReadonlySet<number>, extraNames: readonly (null | string | undefined)[] = []): { seen: Set<number>; tags: T[] } {
  const next = new Set(seen)
  const tags: T[] = []

  for (const event of events) {
    if (next.has(event.seq)) {continue}
    next.add(event.seq)

    if (event.actor?.kind === 'member' && textTagsUser(event.payload.text ?? event.payload.content, extraNames)) {
      tags.push(event)
    }
  }

  return { seen: next, tags }
}

/** Canonical-room alerting: watches the room's event log for member messages
 *  tagging `@user`, badges the room (by canonical key and by name, the two
 *  keys the roster rows read) and toasts while the room is off screen.
 *  Returns whether an unseen tag is outstanding, for the room's live
 *  needs-you state. History present at mount is seeded silently — opening a
 *  room with old tags in it must not ping for them. */
export function useGroupUserTagAlerts({ accentFor, binding, events, members, onOpen, refreshEvents, roomName, visible, youLabel }: {
  accentFor?: (name: string) => string | undefined
  binding: CanonicalGroupBinding
  events: readonly UserTagScanEvent[]
  members: readonly CanonicalRoomMember[]
  onOpen?: () => void
  /** Re-reads the room log (the workspace's own refresh), so a tag landing
   *  while this pane is hidden still reaches the scan below. */
  refreshEvents?: () => void
  roomName?: string
  visible: boolean
  /** The localized "You" label — bots tag this form too. */
  youLabel?: string
}): boolean {
  const [mentioned, setMentioned] = useState(false)
  const seenRef = useRef<null | Set<number>>(null)
  const visibleRef = useRef(visible)
  const refreshRef = useRef(refreshEvents)
  refreshRef.current = refreshEvents
  const key = canonicalGroupKey(binding, binding.roomId)

  // eslint-disable-next-line hermes-desktop/no-atom-mirrored-ref -- latest visibility for the scan effect, which must not re-run on visibility flips alone
  useEffect(() => {
    visibleRef.current = visible

    if (visible) {
      setMentioned(false)
      setGroupNeedsYou([key, roomName], false)
    }
  }, [key, roomName, visible])

  // The workspace polls only while visible, so a hidden pane would never see
  // the tag land. Pushes still arrive here: re-read the log on this room's
  // change broadcasts (the workspace dedupes overlapping reads itself).
  useEffect(() => {
    if (typeof host.onEvent !== 'function') {return}

    return host.onEvent('groups.changed', (event: unknown) => {
      const rooms = (event as { payload?: { room_ids?: unknown } }).payload?.room_ids

      if (Array.isArray(rooms) && !rooms.includes(binding.roomId)) {return}
      refreshRef.current?.()
    })
  }, [binding.roomId])

  // eslint-disable-next-line hermes-desktop/no-atom-mirrored-ref -- processed-seq ledger for alert dedupe; only read and written inside this scan effect
  useEffect(() => {
    if (seenRef.current === null) {
      seenRef.current = new Set(events.map(event => event.seq))

      return
    }

    // The human's tag names: the localized label plus however they appear in
    // their own messages here (other clients stamp a display name).
    const names = [youLabel]
    for (const event of events) {
      if (event.actor?.kind === 'user' && event.actor.display_name) {names.push(event.actor.display_name)}
    }

    const { seen, tags } = scanUserTags(events, seenRef.current, names)
    seenRef.current = seen

    for (const tag of tags) {
      // Landing while the room is on screen needs no ping and no badge: the
      // user is reading it now (and a later visibility flip must not leave a
      // stuck badge behind).
      if (visibleRef.current) {continue}

      const member = members.find(candidate => candidate.member_id === tag.actor?.id)
      const author = tag.actor?.display_name || member?.display_name || member?.handle || tag.actor?.id || 'bot'

      setMentioned(true)
      setGroupNeedsYou([key, roomName], true)
      notifyUserTagged({
        accent: accentFor?.(member?.profile || member?.handle || tag.actor?.id || author),
        author,
        group: roomName || key,
        onOpen
      })
    }
  }, [accentFor, events, key, members, onOpen, roomName, youLabel])

  return mentioned
}
