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

export function renderTelegramHtml(markdown: string): string {
  const rendered: string[] = [];
  let fencedCode: string[] | undefined;

  for (const line of markdown.split("\n")) {
    if (line.startsWith("```")) {
      if (fencedCode) {
        rendered.push(`<pre><code>${escapeHtmlText(fencedCode.join("\n"))}</code></pre>`);
        fencedCode = undefined;
      } else {
        fencedCode = [];
      }
      continue;
    }

    if (fencedCode) {
      fencedCode.push(line);
      continue;
    }

    const heading = /^#{1,6}\s+(.+)$/.exec(line);
    rendered.push(
      heading
        ? `<b>${renderInlineMarkdown(heading[1] ?? "")}</b>`
        : renderInlineMarkdown(line),
    );
  }

  if (fencedCode) {
    rendered.push(escapeHtmlText(["```", ...fencedCode].join("\n")));
  }

  return rendered.join("\n");
}
