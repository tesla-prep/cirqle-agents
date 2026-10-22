import type { MatrixMessageContent } from "../matrix/adapter-matrix-client.js";
import type { MatrixContentUri } from "../matrix/matrix-ids.js";
import type { ManagerMessage, RespondIoAttachment } from "./respond-io-messages.js";

const msgtypes = { image: "m.image", video: "m.video", audio: "m.audio", file: "m.file" } as const;

/** A file Respond.io linked, after the adapter copied it into the homeserver. */
export interface UploadedAttachment {
  attachment: RespondIoAttachment;
  uri: MatrixContentUri;
  size: number;
  mimeType: string;
}

/**
 * The Matrix message a manager's Respond.io message becomes. The bridge sends
 * it from our number; a quick reply has no WhatsApp equivalent on a linked
 * device, so it goes out as text with numbered options. An image description
 * is the caption (`body` beside `filename`).
 */
export function matrixContentOf(message: Exclude<ManagerMessage, { type: "attachment" }>): MatrixMessageContent {
  switch (message.type) {
    case "text":
      return { msgtype: "m.text", body: message.text };
    case "quick_reply":
      return { msgtype: "m.text", body: [message.title, ...message.replies.map((reply, index) => `${index + 1}. ${reply}`)].join("\n") };
    case "location": {
      const coordinates = `${message.latitude},${message.longitude}`;
      return { msgtype: "m.location", body: message.address || coordinates, geo_uri: `geo:${coordinates}` };
    }
  }
}

export function matrixAttachmentContentOf(upload: UploadedAttachment): MatrixMessageContent {
  const fileName = upload.attachment.fileName || fileNameFromUrl(upload.attachment.url);
  const caption = upload.attachment.type === "image" ? upload.attachment.description : undefined;
  return {
    msgtype: msgtypes[upload.attachment.type],
    body: caption || fileName,
    filename: fileName,
    url: upload.uri,
    info: { mimetype: upload.mimeType, size: upload.size },
  };
}

export function fileNameFromUrl(url: string): string {
  return decodeURIComponent(new URL(url).pathname.split("/").pop() || "") || "file";
}
