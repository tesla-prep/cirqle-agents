function escapeHtmlText(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function escapeHtmlAttribute(value: string): string {
  return escapeHtmlText(value).replaceAll('"', "&quot;");
}

function safeHttpUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:"
      ? url.toString()
      : undefined;
  } catch {
    return undefined;
  }
}

function renderInlineMarkdown(value: string): string {
  let rendered = "";
  let index = 0;

  while (index < value.length) {
    if (value[index] === "\\" && index + 1 < value.length) {
      rendered += escapeHtmlText(value[index + 1] ?? "");
      index += 2;
      continue;
    }

    if (value[index] === "`") {
      const end = value.indexOf("`", index + 1);
      if (end !== -1) {
        rendered += `<code>${escapeHtmlText(value.slice(index + 1, end))}</code>`;
        index = end + 1;
        continue;
      }
    }

    if (value.startsWith("**", index)) {
      const end = value.indexOf("**", index + 2);
      if (end !== -1) {
        rendered += `<b>${renderInlineMarkdown(value.slice(index + 2, end))}</b>`;
        index = end + 2;
        continue;
      }
      rendered += "**";
      index += 2;
      continue;
    }

    if (value[index] === "[") {
      const labelEnd = value.indexOf("](", index + 1);
      const urlEnd = labelEnd === -1 ? -1 : value.indexOf(")", labelEnd + 2);
      if (labelEnd !== -1 && urlEnd !== -1) {
        const rawUrl = value.slice(labelEnd + 2, urlEnd);
        const url = safeHttpUrl(rawUrl);
        if (url) {
          const label = value.slice(index + 1, labelEnd);
          rendered += `<a href="${escapeHtmlAttribute(url)}">${renderInlineMarkdown(label)}</a>`;
          index = urlEnd + 1;
          continue;
        }
      }
    }

    if (value[index] === "*") {
      const end = value.indexOf("*", index + 1);
      if (end !== -1) {
        rendered += `<i>${renderInlineMarkdown(value.slice(index + 1, end))}</i>`;
        index = end + 1;
        continue;
      }
    }

    rendered += escapeHtmlText(value[index] ?? "");
    index += 1;
  }

  return rendered;
}

function splitTableRow(line: string): string[] | undefined {
  const cells: string[] = [];
  let cell = "";
  let hasSeparator = false;
  let inCode = false;

  for (let index = 0; index < line.length; index += 1) {
    const character = line[index] ?? "";

    if (character === "\\" && index + 1 < line.length) {
      cell += character + (line[index + 1] ?? "");
      index += 1;
      continue;
    }

    if (character === "`") {
      inCode = !inCode;
      cell += character;
      continue;
    }

    if (character === "|" && !inCode) {
      cells.push(cell.trim());
      cell = "";
      hasSeparator = true;
      continue;
    }

    cell += character;
  }

  if (!hasSeparator || inCode) {
    return undefined;
  }

  cells.push(cell.trim());
  if (cells[0] === "") {
    cells.shift();
  }
  if (cells.at(-1) === "") {
    cells.pop();
  }

  return cells;
}

function isTableSeparator(cells: readonly string[]): boolean {
  return cells.length >= 2 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

interface RenderedTable {
  html: string;
  nextLineIndex: number;
}

function renderTable(
  sourceLines: readonly string[],
  headerLineIndex: number,
): RenderedTable | undefined {
  const headers = splitTableRow(sourceLines[headerLineIndex] ?? "");
  const separators = splitTableRow(sourceLines[headerLineIndex + 1] ?? "");

  if (
    !headers ||
    headers.length < 2 ||
    !separators ||
    separators.length !== headers.length ||
    !isTableSeparator(separators)
  ) {
    return undefined;
  }

  const rows: string[][] = [];
  let nextLineIndex = headerLineIndex + 2;

  while (nextLineIndex < sourceLines.length) {
    const row = splitTableRow(sourceLines[nextLineIndex] ?? "");
    if (!row) {
      break;
    }
    if (row.length > headers.length) {
      return undefined;
    }
    rows.push([...row, ...Array<string>(headers.length - row.length).fill("")]);
    nextLineIndex += 1;
  }

  if (rows.length === 0) {
    return undefined;
  }

  return {
    html: `<ul>${rows.map(row => {
      const primary = row[0] ?? "";
      const renderedRow = primary
        ? [`<b>${renderInlineMarkdown(primary)}</b>`]
        : [];

      for (let columnIndex = 1; columnIndex < headers.length; columnIndex += 1) {
        const value = row[columnIndex] ?? "";
        if (!value) {
          continue;
        }
        renderedRow.push(
          `<b>${renderInlineMarkdown(headers[columnIndex] ?? "")}:</b> ${renderInlineMarkdown(value)}`,
        );
      }
      return `<li>${renderedRow.join("<br>") || "—"}</li>`;
    }).join("")}</ul>`,
    nextLineIndex,
  };
}

export function renderTelegramRichHtml(markdown: string): string {
  const renderedBlocks: string[] = [];
  const paragraphLines: string[] = [];
  let listKind: "ol" | "ul" | undefined;
  let listItems: string[] = [];
  let fencedCode: string[] | undefined;
  const sourceLines = markdown.split("\n");
  let lineIndex = 0;

  const flushParagraph = (): void => {
    if (paragraphLines.length === 0) return;
    renderedBlocks.push(`<p>${paragraphLines.join("<br>")}</p>`);
    paragraphLines.length = 0;
  };
  const flushList = (): void => {
    if (!listKind || listItems.length === 0) return;
    renderedBlocks.push(
      `<${listKind}>${listItems.map(item => `<li>${item}</li>`).join("")}</${listKind}>`,
    );
    listKind = undefined;
    listItems = [];
  };
  const startListItem = (kind: "ol" | "ul", item: string): void => {
    flushParagraph();
    if (listKind && listKind !== kind) flushList();
    listKind = kind;
    listItems.push(renderInlineMarkdown(item));
  };

  while (lineIndex < sourceLines.length) {
    const line = sourceLines[lineIndex] ?? "";
    if (line.startsWith("```")) {
      if (fencedCode) {
        renderedBlocks.push(
          `<pre><code>${escapeHtmlText(fencedCode.join("\n"))}</code></pre>`,
        );
        fencedCode = undefined;
      } else {
        flushParagraph();
        flushList();
        fencedCode = [];
      }
      lineIndex += 1;
      continue;
    }

    if (fencedCode) {
      fencedCode.push(line);
      lineIndex += 1;
      continue;
    }

    const table = renderTable(sourceLines, lineIndex);
    if (table) {
      flushParagraph();
      flushList();
      renderedBlocks.push(table.html);
      lineIndex = table.nextLineIndex;
      continue;
    }

    if (line.trim() === "") {
      flushParagraph();
      flushList();
      lineIndex += 1;
      continue;
    }

    const heading = /^#{1,6}\s+(.+)$/.exec(line);
    if (heading) {
      flushParagraph();
      flushList();
      const level = line.indexOf(" ");
      renderedBlocks.push(
        `<h${level}>${renderInlineMarkdown(heading[1] ?? "")}</h${level}>`,
      );
      lineIndex += 1;
      continue;
    }

    const unorderedItem = /^\s*(?:[-+*]|•)\s+(.+)$/.exec(line);
    if (unorderedItem) {
      startListItem("ul", unorderedItem[1] ?? "");
      lineIndex += 1;
      continue;
    }
    const orderedItem = /^\s*\d+[.)]\s+(.+)$/.exec(line);
    if (orderedItem) {
      startListItem("ol", orderedItem[1] ?? "");
      lineIndex += 1;
      continue;
    }
    if (listItems.length > 0 && /^\s{2,}\S/u.test(line)) {
      const lastItemIndex = listItems.length - 1;
      listItems[lastItemIndex] = `${listItems[lastItemIndex]}<br>${renderInlineMarkdown(line.trim())}`;
      lineIndex += 1;
      continue;
    }

    flushList();
    paragraphLines.push(renderInlineMarkdown(line));
    lineIndex += 1;
  }

  if (fencedCode) {
    renderedBlocks.push(
      `<pre><code>${escapeHtmlText(fencedCode.join("\n"))}</code></pre>`,
    );
  }
  flushParagraph();
  flushList();

  return renderedBlocks.join("");
}

const SECONDS_PER_MINUTE = 60;

// Working time excludes the stretches where a run sits idle waiting for the
// human, so a clarification answered a day later still reports the seconds the
// agent actually spent. Deliveries recorded before a run started timing itself
// carry no figure at all, and that has to read as zero rather than NaN.
function formatWorkedTime(workedMs: number): string {
  const totalSeconds = Number.isFinite(workedMs)
    ? Math.max(0, Math.round(workedMs / 1_000))
    : 0;
  if (totalSeconds < SECONDS_PER_MINUTE) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / SECONDS_PER_MINUTE);
  const seconds = totalSeconds % SECONDS_PER_MINUTE;
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}

// The model arrives as a configuration value such as "codex", and both the
// signature and the thinking indicator show it to the reader as a label.
export function displayModelName(modelName: string): string {
  return modelName.charAt(0).toUpperCase() + modelName.slice(1);
}

export function renderTelegramAgentRunFooter(
  modelName: string,
  workedMs: number,
): string {
  return `<footer>⏱ <code>${escapeHtmlText(displayModelName(modelName))}</code> · ${formatWorkedTime(workedMs)}</footer>`;
}
