import type { TerminalThread } from "@/stores/terminal-store";

function fenceFor(text: string): string {
  let fence = "```";
  while (text.includes(fence)) {
    fence += "`";
  }
  return fence;
}

export function terminalThreadToMarkdown(params: {
  thread: TerminalThread;
  transcript: string;
  archivedAt: string;
}): string {
  const { thread, transcript, archivedAt } = params;
  const body = transcript.trimEnd();
  const fence = fenceFor(body);

  return [
    `# ${thread.title || "Terminal"}`,
    "",
    `- Archived: ${archivedAt}`,
    `- Working directory: \`${thread.cwd || "~"}\``,
    "",
    "## Transcript",
    "",
    `${fence}text`,
    body || "(empty transcript)",
    fence,
    "",
  ].join("\n");
}
