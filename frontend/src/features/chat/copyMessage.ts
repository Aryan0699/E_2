import type { Message } from "../../types";

/** Copy every visible part of a chat message in reading order. */
export function copyMessageText(message: Message): string {
  return message.content.map((part) => {
    switch (part.kind) {
      case "text": return part.text;
      case "warning": return `Security notice\n${part.text}`;
      case "error": return `Couldn't finish this request\n${part.text}`;
      case "clarification": return `A little more detail\n${part.text}${part.options.length ? `\n${part.options.join("\n")}` : ""}`;
      case "result": return [part.text, part.hash].filter(Boolean).join("\n");
      case "tool": return `${part.name} ${part.status}`.trim();
    }
  }).filter(Boolean).join("\n\n");
}
