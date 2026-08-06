import type { PhotoSize, Update } from "grammy/types";

interface TelegramInboundMessageIdentity {
  source: "telegram";
  updateId: number;
  chatId: number;
  messageId: number;
  sentAt: number;
  senderTelegramUserId?: number;
  mediaGroupId?: string;
}

interface TelegramTextContent {
  kind: "text";
  text: string;
}

interface TelegramDocumentContent {
  kind: "document";
  fileId: string;
  fileUniqueId: string;
  filename?: string;
  mimeType?: string;
  byteSize?: number;
  caption?: string;
}

interface TelegramPhotoContent {
  kind: "photo";
  fileId: string;
  fileUniqueId: string;
  width: number;
  height: number;
  byteSize?: number;
  caption?: string;
}

interface TelegramPhotoAlbumContent {
  kind: "photo_album";
  photos: readonly TelegramPhotoContent[];
  caption?: string;
}

export type TelegramInboundMessage = TelegramInboundMessageIdentity &
  (
    | { content: TelegramTextContent }
    | { content: TelegramDocumentContent }
    | { content: TelegramPhotoContent }
    | { content: TelegramPhotoAlbumContent }
  );

export function combineTelegramPhotoAlbum(
  messages: readonly TelegramInboundMessage[],
): TelegramInboundMessage | undefined {
  const ordered = [...messages].sort(
    (left, right) => left.messageId - right.messageId,
  );
  const first = ordered[0];
  if (!first?.mediaGroupId) {
    return undefined;
  }

  const photos: TelegramPhotoContent[] = [];
  const captions: string[] = [];
  const seenPhotos = new Set<string>();
  for (const message of ordered) {
    if (
      message.mediaGroupId !== first.mediaGroupId ||
      message.chatId !== first.chatId ||
      message.senderTelegramUserId !== first.senderTelegramUserId ||
      message.content.kind !== "photo"
    ) {
      return undefined;
    }
    if (!seenPhotos.has(message.content.fileUniqueId)) {
      seenPhotos.add(message.content.fileUniqueId);
      photos.push(message.content);
    }
    const caption = message.content.caption?.trim();
    if (caption && !captions.includes(caption)) {
      captions.push(caption);
    }
  }
  if (photos.length === 0) {
    return undefined;
  }

  return {
    source: "telegram",
    updateId: first.updateId,
    chatId: first.chatId,
    messageId: first.messageId,
    sentAt: first.sentAt,
    ...(first.senderTelegramUserId === undefined
      ? {}
      : { senderTelegramUserId: first.senderTelegramUserId }),
    mediaGroupId: first.mediaGroupId,
    content: {
      kind: "photo_album",
      photos,
      ...(captions.length > 0 ? { caption: captions.join("\n") } : {}),
    },
  };
}

function selectHighestResolutionPhoto(
  photos: readonly PhotoSize[],
): PhotoSize | undefined {
  let selected: PhotoSize | undefined;
  let selectedIndex = -1;

  for (const [index, photo] of photos.entries()) {
    if (!selected) {
      selected = photo;
      selectedIndex = index;
      continue;
    }

    const area = photo.width * photo.height;
    const selectedArea = selected.width * selected.height;
    const byteSize = photo.file_size ?? -1;
    const selectedByteSize = selected.file_size ?? -1;

    if (
      area > selectedArea ||
      (area === selectedArea && byteSize > selectedByteSize) ||
      (area === selectedArea &&
        byteSize === selectedByteSize &&
        index > selectedIndex)
    ) {
      selected = photo;
      selectedIndex = index;
    }
  }

  return selected;
}

export function normalizeTelegramInboundMessage(
  update: Update,
): TelegramInboundMessage | undefined {
  const message = update.message;

  if (!message) {
    return undefined;
  }

  const identity: TelegramInboundMessageIdentity = {
    source: "telegram",
    updateId: update.update_id,
    chatId: message.chat.id,
    messageId: message.message_id,
    sentAt: message.date,
    ...(message.from ? { senderTelegramUserId: message.from.id } : {}),
    ...(message.media_group_id
      ? { mediaGroupId: message.media_group_id }
      : {}),
  };

  if (message.text !== undefined) {
    return {
      ...identity,
      content: {
        kind: "text",
        text: message.text,
      },
    };
  }

  if (message.document && !message.animation) {
    return {
      ...identity,
      content: {
        kind: "document",
        fileId: message.document.file_id,
        fileUniqueId: message.document.file_unique_id,
        ...(message.document.file_name
          ? { filename: message.document.file_name }
          : {}),
        ...(message.document.mime_type
          ? { mimeType: message.document.mime_type }
          : {}),
        ...(message.document.file_size !== undefined
          ? { byteSize: message.document.file_size }
          : {}),
        ...(message.caption !== undefined
          ? { caption: message.caption }
          : {}),
      },
    };
  }

  if (message.photo && !message.live_photo) {
    const photo = selectHighestResolutionPhoto(message.photo);

    if (!photo) {
      return undefined;
    }

    return {
      ...identity,
      content: {
        kind: "photo",
        fileId: photo.file_id,
        fileUniqueId: photo.file_unique_id,
        width: photo.width,
        height: photo.height,
        ...(photo.file_size !== undefined
          ? { byteSize: photo.file_size }
          : {}),
        ...(message.caption !== undefined
          ? { caption: message.caption }
          : {}),
      },
    };
  }

  return undefined;
}
