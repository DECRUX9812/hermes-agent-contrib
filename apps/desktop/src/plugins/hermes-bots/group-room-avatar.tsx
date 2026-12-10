import { useValue } from '@hermes/plugin-sdk'

import { avatarColor, botAppearance, BotBadge } from './avatar'
import { isBackfilledFacePng } from './avatar-image'
import { $botMeta } from './data'

/** The lane-color lookup matching `RoomBotAvatar`'s face: one hook for the whole
 *  room, returning the `avatarFor`-style name → color function, so a message bubble
 *  wears the same color its speaker's avatar does. */
export function useRoomAccentFor() {
  const meta = useValue($botMeta) as Record<string, Parameters<typeof botAppearance>[1]>

  return (name: string) => avatarColor(botAppearance(name, meta?.[name]).color, name)
}

/** A bot's face from its Bot Mode appearance (custom image/pet, else its shape + color). */
export function RoomBotAvatar({ name, size = 24 }: { name: string; size?: number }) {
  const meta = useValue($botMeta) as Record<string, Parameters<typeof botAppearance>[1]>
  const appearance = botAppearance(name, meta?.[name])
  const photo = appearance.image && !isBackfilledFacePng(appearance.image) ? appearance.image : null

  return <BotBadge color={avatarColor(appearance.color, name)} image={photo} name={name} shape={appearance.shape} size={size} />
}
