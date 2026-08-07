import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PDFDocument } from "pdf-lib";
import { z } from "zod";

import type { TelegramInboundMessage } from "./telegram-inbound-message.js";

const MEDIA_DIRECTORY_PREFIX = "cirqle-invoice-media-";
const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const supportedMediaTypes = [
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;

type SupportedMediaType = (typeof supportedMediaTypes)[number];
const supportedPhotoMediaTypes: readonly SupportedMediaType[] = [
  "image/jpeg",
  "image/png",
  "image/webp",
];

export interface LocalInvoiceMedia {
  directory: string;
  path: string;
  mediaType: SupportedMediaType;
  byteSize: number;
}

export class TelegramMediaError extends Error {
  readonly code: "download" | "size" | "type";

  constructor(code: "download" | "size" | "type") {
    super(`Telegram media failed validation: ${code}.`);
    this.name = "TelegramMediaError";
    this.code = code;
  }
}

const telegramGetFileResponseSchema = z.object({
  ok: z.literal(true),
  result: z.object({
    file_path: z.string().trim().min(1),
    file_size: z.number().int().nonnegative().optional(),
  }),
});

function mediaMetadata(message: TelegramInboundMessage): {
  fileId: string;
  acceptedMediaTypes: readonly SupportedMediaType[];
  declaredByteSize?: number;
  declaredMediaType?: string;
} {
  if (
    message.content.kind === "text" ||
    message.content.kind === "photo_album"
  ) {
    throw new TelegramMediaError("type");
  }

  return {
    fileId: message.content.fileId,
    acceptedMediaTypes:
      message.content.kind === "photo"
        ? supportedPhotoMediaTypes
        : supportedMediaTypes,
    ...(message.content.byteSize !== undefined
      ? { declaredByteSize: message.content.byteSize }
      : {}),
    ...(message.content.kind === "document" && message.content.mimeType
        ? { declaredMediaType: message.content.mimeType }
        : {}),
  };
}

function detectMediaType(bytes: Buffer): SupportedMediaType | undefined {
  if (bytes.subarray(0, 5).toString("ascii") === "%PDF-") {
    return "application/pdf";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png";
  }
  if (
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }

  return undefined;
}

async function readResponseBounded(
  response: Response,
  maxBytes: number,
): Promise<Buffer> {
  const contentLength = response.headers.get("content-length");
  if (contentLength && Number(contentLength) > maxBytes) {
    throw new TelegramMediaError("size");
  }
  if (!response.ok || !response.body) {
    throw new TelegramMediaError("download");
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let byteSize = 0;

  while (true) {
    const chunk = await reader.read();
    if (chunk.done) {
      break;
    }

    byteSize += chunk.value.byteLength;
    if (byteSize > maxBytes) {
      await reader.cancel();
      throw new TelegramMediaError("size");
    }
    chunks.push(chunk.value);
  }

  return Buffer.concat(chunks);
}

function telegramFileUrl(botToken: string, filePath: string): string {
  if (filePath.split("/").some((part) => part === "..")) {
    throw new TelegramMediaError("download");
  }

  const encodedPath = filePath
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
  return `https://api.telegram.org/file/bot${botToken}/${encodedPath}`;
}

async function downloadSingleTelegramInvoiceMedia(options: {
  message: TelegramInboundMessage;
  botToken: string;
  maxBytes: number;
  signal?: AbortSignal;
}): Promise<LocalInvoiceMedia> {
  const metadata = mediaMetadata(options.message);
  if (
    metadata.declaredByteSize !== undefined &&
    metadata.declaredByteSize > options.maxBytes
  ) {
    throw new TelegramMediaError("size");
  }
  if (
    metadata.declaredMediaType !== undefined &&
    !supportedMediaTypes.includes(
      metadata.declaredMediaType as SupportedMediaType,
    )
  ) {
    throw new TelegramMediaError("type");
  }

  const directory = await mkdtemp(join(tmpdir(), MEDIA_DIRECTORY_PREFIX));
  await chmod(directory, PRIVATE_DIRECTORY_MODE);
  const localPath = join(directory, "input.bin");

  try {
    const getFileUrl = new URL(
      `https://api.telegram.org/bot${options.botToken}/getFile`,
    );
    getFileUrl.searchParams.set("file_id", metadata.fileId);
    const getFileResponse = await fetch(getFileUrl, {
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const getFilePayload = telegramGetFileResponseSchema.parse(
      await getFileResponse.json(),
    );
    if (
      getFilePayload.result.file_size !== undefined &&
      getFilePayload.result.file_size > options.maxBytes
    ) {
      throw new TelegramMediaError("size");
    }

    const fileResponse = await fetch(
      telegramFileUrl(options.botToken, getFilePayload.result.file_path),
      options.signal ? { signal: options.signal } : undefined,
    );
    const bytes = await readResponseBounded(fileResponse, options.maxBytes);
    const mediaType = detectMediaType(bytes);

    if (
      !mediaType ||
      !metadata.acceptedMediaTypes.includes(mediaType) ||
      (metadata.declaredMediaType && metadata.declaredMediaType !== mediaType)
    ) {
      throw new TelegramMediaError("type");
    }

    await writeFile(localPath, bytes, { flag: "wx", mode: PRIVATE_FILE_MODE });
    return {
      directory,
      path: localPath,
      mediaType,
      byteSize: bytes.byteLength,
    };
  } catch (error) {
    await removeLocalInvoiceMedia(directory);
    if (error instanceof TelegramMediaError) {
      throw error;
    }
    throw new TelegramMediaError("download");
  }
}

async function downloadTelegramPhotoAlbum(options: {
  message: TelegramInboundMessage;
  botToken: string;
  maxBytes: number;
  signal?: AbortSignal;
}): Promise<LocalInvoiceMedia> {
  if (options.message.content.kind !== "photo_album") {
    throw new TelegramMediaError("type");
  }
  const downloaded: LocalInvoiceMedia[] = [];
  let sourceByteSize = 0;
  let albumDirectory: string | undefined;

  try {
    for (const photo of options.message.content.photos) {
      const remainingBytes = options.maxBytes - sourceByteSize;
      if (remainingBytes <= 0) {
        throw new TelegramMediaError("size");
      }
      const photoMessage: TelegramInboundMessage = {
        source: options.message.source,
        updateId: options.message.updateId,
        chatId: options.message.chatId,
        messageId: options.message.messageId,
        sentAt: options.message.sentAt,
        ...(options.message.senderTelegramUserId === undefined
          ? {}
          : { senderTelegramUserId: options.message.senderTelegramUserId }),
        ...(options.message.mediaGroupId
          ? { mediaGroupId: options.message.mediaGroupId }
          : {}),
        content: photo,
      };
      const media = await downloadSingleTelegramInvoiceMedia({
        message: photoMessage,
        botToken: options.botToken,
        maxBytes: remainingBytes,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      downloaded.push(media);
      sourceByteSize += media.byteSize;
    }

    const pdf = await PDFDocument.create();
    for (const media of downloaded) {
      if (media.mediaType !== "image/jpeg") {
        throw new TelegramMediaError("type");
      }
      const image = await pdf.embedJpg(await readLocalInvoiceMedia(media));
      const page = pdf.addPage([image.width, image.height]);
      page.drawImage(image, {
        x: 0,
        y: 0,
        width: image.width,
        height: image.height,
      });
    }
    const pdfBytes = Buffer.from(
      await pdf.save({ addDefaultPage: false, useObjectStreams: false }),
    );
    if (pdfBytes.byteLength > options.maxBytes) {
      throw new TelegramMediaError("size");
    }

    albumDirectory = await mkdtemp(join(tmpdir(), MEDIA_DIRECTORY_PREFIX));
    await chmod(albumDirectory, PRIVATE_DIRECTORY_MODE);
    const albumPath = join(albumDirectory, "album.pdf");
    await writeFile(albumPath, pdfBytes, {
      flag: "wx",
      mode: PRIVATE_FILE_MODE,
    });
    return {
      directory: albumDirectory,
      path: albumPath,
      mediaType: "application/pdf",
      byteSize: pdfBytes.byteLength,
    };
  } catch (error) {
    if (albumDirectory) {
      await removeLocalInvoiceMedia(albumDirectory).catch(() => undefined);
    }
    if (error instanceof TelegramMediaError) {
      throw error;
    }
    throw new TelegramMediaError("type");
  } finally {
    await Promise.all(
      downloaded.map(async (media) => {
        await removeLocalInvoiceMedia(media.directory).catch(() => undefined);
      }),
    );
  }
}

export async function downloadTelegramInvoiceMedia(options: {
  message: TelegramInboundMessage;
  botToken: string;
  maxBytes: number;
  signal?: AbortSignal;
}): Promise<LocalInvoiceMedia> {
  if (options.message.content.kind === "photo_album") {
    return await downloadTelegramPhotoAlbum({
      ...options,
      message: options.message,
    });
  }
  return await downloadSingleTelegramInvoiceMedia(options);
}

export async function removeLocalInvoiceMedia(directory: string): Promise<void> {
  await rm(directory, { force: true, recursive: true });
}

export async function cleanupStaleInvoiceMedia(
  maxAgeMs: number,
  now = Date.now(),
): Promise<void> {
  const directoryEntries = await readdir(tmpdir(), { withFileTypes: true });

  await Promise.all(
    directoryEntries
      .filter(
        (entry) =>
          entry.isDirectory() && entry.name.startsWith(MEDIA_DIRECTORY_PREFIX),
      )
      .map(async (entry) => {
        const directory = join(tmpdir(), entry.name);
        const metadata = await stat(directory);
        if (now - metadata.mtimeMs > maxAgeMs) {
          await removeLocalInvoiceMedia(directory);
        }
      }),
  );
}

export async function readLocalInvoiceMedia(
  localMedia: LocalInvoiceMedia,
): Promise<Buffer> {
  return await readFile(localMedia.path);
}
