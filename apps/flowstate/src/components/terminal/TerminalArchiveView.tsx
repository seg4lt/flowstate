import * as React from "react";
import { useNavigate } from "@tanstack/react-router";
import { Archive, Copy, X } from "lucide-react";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { Button } from "@/components/ui/button";
import { MarkdownContent } from "@/components/chat/messages/markdown-content";
import { useCopy } from "@/hooks/use-copy";
import { useTerminal } from "@/stores/terminal-store";

interface TerminalArchiveViewProps {
  archiveId: string;
}

export function TerminalArchiveView({ archiveId }: TerminalArchiveViewProps) {
  const { state, dispatch } = useTerminal();
  const navigate = useNavigate();
  const copy = useCopy();
  const archive = state.archivedTerminalThreads.find((a) => a.id === archiveId);

  const handleDelete = React.useCallback(() => {
    dispatch({ type: "delete_terminal_archive", id: archiveId });
    void navigate({ to: "/" });
  }, [archiveId, dispatch, navigate]);

  if (!archive) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <header
          data-tauri-drag-region
          className="flex h-8 shrink-0 items-center gap-1 border-b border-border px-2 text-sm"
        >
          <SidebarTrigger />
          <span className="text-muted-foreground">Archive not found</span>
        </header>
        <div className="flex flex-1 items-center justify-center p-8 text-sm text-muted-foreground">
          This terminal archive is no longer available.
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      <header
        data-tauri-drag-region
        className="flex h-8 shrink-0 items-center gap-2 border-b border-border px-2 text-sm"
      >
        <SidebarTrigger />
        <Archive className="size-3.5 shrink-0 text-muted-foreground" />
        <span
          data-tauri-drag-region
          className="min-w-0 flex-1 truncate font-medium"
        >
          {archive.title}
        </span>
        <Button
          variant="outline"
          size="icon-xs"
          onClick={() => void copy(archive.markdown, "Archive copied")}
          title="Copy markdown"
          aria-label="Copy markdown"
        >
          <Copy className="h-3 w-3" />
        </Button>
        <Button
          variant="outline"
          size="icon-xs"
          onClick={handleDelete}
          title="Delete archive"
          aria-label="Delete archive"
        >
          <X className="h-3 w-3" />
        </Button>
      </header>
      <main className="min-h-0 flex-1 overflow-auto bg-background p-6">
        <article className="mx-auto max-w-4xl text-sm">
          <MarkdownContent content={archive.markdown} />
        </article>
      </main>
    </div>
  );
}
