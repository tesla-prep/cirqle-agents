import type { BridgeName } from "../matrix-ids.js";

/**
 * WhatsApp channels (one-way broadcasts), opened from the «➕ Новый чат» room:
 *
 *   staff: "канал Новости школы" ──> bridge create_group/channel as the owner ──> channel room ──> link back
 *
 * Staff then post text, photos and videos in that room; they go out through the
 * number like any relayed message. Our bridge build adds the channel type
 * (github.com/tesla-prep/mautrix-whatsapp, CIRQLE.md).
 */

/** The channel name in "канал Name" / "channel Name"; undefined for anything else or on Telegram. */
export function parseNewChannelCommand(text: string, bridge: BridgeName): { name: string } | undefined {
  if (bridge !== "whatsapp") return undefined;
  const name = text.trim().match(/^(?:канал|channel)\s+(.+)$/is)?.[1]?.trim();
  return name ? { name } : undefined;
}

/** WhatsApp limits a channel name to 100 characters. */
export const channelNameMaxLength = 100;

export const newChannelHelp = [
  "",
  "Как создать канал WhatsApp",
  "1. Напишите в эту комнату слово «канал» и название, например: канал Новости школы",
  "2. Бот ответит ссылкой на канал. Всё, что вы туда напишете, включая фото и видео, увидят подписчики канала.",
];
