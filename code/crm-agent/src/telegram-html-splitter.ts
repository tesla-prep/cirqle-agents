const TELEGRAM_TEXT_LIMIT = 4_096;
const TELEGRAM_HTML_TAG =
  /^(?:<(b|i|code|pre|a|p|h[1-6]|ul|ol|li|footer)(?:\s[^>]*)?>|<\/(b|i|code|pre|a|p|h[1-6]|ul|ol|li|footer)>|<(br)\s*\/?>)$/;
const TELEGRAM_HTML_ENTITY = /^&(amp|lt|gt|quot);/;

interface HtmlToken {
  raw: string;
  textLength: number;
  whitespace: boolean;
  openingTag?: string;
  closingTag?: string;
}

interface OpenHtmlTag {
  name: string;
  raw: string;
}

function tokenizeTelegramHtml(html: string): HtmlToken[] {
  const tokens: HtmlToken[] = [];
  let index = 0;

  while (index < html.length) {
    if (html[index] === "<") {
      const end = html.indexOf(">", index + 1);
      if (end !== -1) {
        const raw = html.slice(index, end + 1);
        const tag = TELEGRAM_HTML_TAG.exec(raw);
        if (tag) {
          if (tag[3]) {
            tokens.push({ raw, textLength: 1, whitespace: true });
            index = end + 1;
            continue;
          }
          tokens.push({
            raw,
            textLength: 0,
            whitespace: false,
            ...(tag[1] ? { openingTag: tag[1] } : {}),
            ...(tag[2] ? { closingTag: tag[2] } : {}),
          });
          index = end + 1;
          continue;
        }
      }
    }

    if (html[index] === "&") {
      const entity = TELEGRAM_HTML_ENTITY.exec(html.slice(index));
      if (entity) {
        const raw = entity[0];
        tokens.push({ raw, textLength: 1, whitespace: false });
        index += raw.length;
        continue;
      }
    }

    const codePoint = html.codePointAt(index);
    const raw = String.fromCodePoint(codePoint ?? 0);
    tokens.push({
      raw,
      textLength: raw.length,
      whitespace: /^\s$/u.test(raw),
    });
    index += raw.length;
  }

  return tokens;
}

function groupAtWhitespace(tokens: readonly HtmlToken[]): HtmlToken[][] {
  const groups: HtmlToken[][] = [];
  let group: HtmlToken[] = [];

  for (const token of tokens) {
    group.push(token);
    if (token.whitespace) {
      groups.push(group);
      group = [];
    }
  }
  if (group.length > 0) groups.push(group);
  return groups;
}

function groupTextLength(tokens: readonly HtmlToken[]): number {
  return tokens.reduce((length, token) => length + token.textLength, 0);
}

export function splitTelegramRichHtml(
  html: string,
  textLimit = TELEGRAM_TEXT_LIMIT,
): string[] {
  if (!Number.isInteger(textLimit) || textLimit < 1) {
    throw new RangeError("Telegram text limit must be a positive integer.");
  }

  const chunks: string[] = [];
  const openTags: OpenHtmlTag[] = [];
  let chunk = "";
  let chunkTextLength = 0;

  const finishChunk = (): void => {
    if (chunkTextLength === 0) return;
    const closingTags = openTags
      .toReversed()
      .map(tag => `</${tag.name}>`)
      .join("");
    chunks.push(chunk + closingTags);
    chunk = openTags.map(tag => tag.raw).join("");
    chunkTextLength = 0;
  };

  const appendToken = (token: HtmlToken): void => {
    if (
      token.textLength > 0 &&
      chunkTextLength > 0 &&
      chunkTextLength + token.textLength > textLimit
    ) {
      finishChunk();
    }

    chunk += token.raw;
    chunkTextLength += token.textLength;
    if (token.openingTag) {
      openTags.push({ name: token.openingTag, raw: token.raw });
    } else if (token.closingTag) {
      const openTag = openTags.pop();
      if (!openTag || openTag.name !== token.closingTag) {
        throw new Error("Rendered Telegram HTML contains mismatched tags.");
      }
    }
  };

  for (const group of groupAtWhitespace(tokenizeTelegramHtml(html))) {
    const groupLength = groupTextLength(group);
    if (
      groupLength <= textLimit &&
      chunkTextLength > 0 &&
      chunkTextLength + groupLength > textLimit
    ) {
      finishChunk();
    }
    for (const token of group) appendToken(token);
  }

  if (openTags.length > 0) {
    throw new Error("Rendered Telegram HTML contains unclosed tags.");
  }
  if (chunkTextLength > 0) chunks.push(chunk);
  return chunks;
}
