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
  lines: string[];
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
    lines: rows.flatMap((row, rowIndex) => {
      const primary = row[0] ?? "";
      const renderedRow = [
        primary ? `• <b>${renderInlineMarkdown(primary)}</b>` : "•",
      ];

      for (let columnIndex = 1; columnIndex < headers.length; columnIndex += 1) {
        const value = row[columnIndex] ?? "";
        if (!value) {
          continue;
        }
        renderedRow.push(
          `  <b>${renderInlineMarkdown(headers[columnIndex] ?? "")}:</b> ${renderInlineMarkdown(value)}`,
        );
      }

      if (rowIndex < rows.length - 1) {
        renderedRow.push("");
      }
      return renderedRow;
    }),
    nextLineIndex,
  };
}

export function renderTelegramHtml(markdown: string): string {
  const rendered: string[] = [];
  let fencedCode: string[] | undefined;
  const sourceLines = markdown.split("\n");
  let lineIndex = 0;

  while (lineIndex < sourceLines.length) {
    const line = sourceLines[lineIndex] ?? "";
    if (line.startsWith("```")) {
      if (fencedCode) {
        rendered.push(`<pre><code>${escapeHtmlText(fencedCode.join("\n"))}</code></pre>`);
        fencedCode = undefined;
      } else {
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
      rendered.push(...table.lines);
      lineIndex = table.nextLineIndex;
      continue;
    }

    const heading = /^#{1,6}\s+(.+)$/.exec(line);
    rendered.push(
      heading
        ? `<b>${renderInlineMarkdown(heading[1] ?? "")}</b>`
        : renderInlineMarkdown(line),
    );
    lineIndex += 1;
  }

  if (fencedCode) {
    rendered.push(escapeHtmlText(["```", ...fencedCode].join("\n")));
  }

  return rendered.join("\n");
}
