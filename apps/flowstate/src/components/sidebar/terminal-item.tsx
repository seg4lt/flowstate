import * as React from "react";
import {
  Bot,
  EllipsisVertical,
  ExternalLink,
  GitBranch,
  SquareTerminal,
  X,
  Trash2,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  SidebarMenuSubButton,
  SidebarMenuSubItem,
} from "@/components/ui/sidebar";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { TerminalNotification } from "@/stores/terminal-store";
import { BrailleSpinner } from "@/components/chat/braille-spinner";
import { CopyBranchButton } from "./thread-item";

interface TerminalItemProps {
  tabId: string;
  title: string;
  notification: TerminalNotification;
  /** Agent-owned terminal (opened via MCP `terminal_open`). */
  agentSessionId?: string;
  /** True when this tab is both active in its project AND the dock is open. */
  isActive: boolean;
  worktreeBranch?: string | null;
  worktreePath?: string | null;
  onClick: () => void;
  onRename: (title: string) => void;
  onClose: () => void;
  onPopout: () => void;
}

export function TerminalItem({
  title,
  notification,
  agentSessionId,
  isActive,
  worktreeBranch = null,
  worktreePath = null,
  onClick,
  onRename,
  onClose,
  onPopout,
}: TerminalItemProps) {
  const [editing, setEditing] = React.useState(false);
  const [draft, setDraft] = React.useState(title);
  const inputRef = React.useRef<HTMLInputElement>(null);

  React.useEffect(() => {
    setDraft(title);
  }, [title]);

  React.useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);

  function commitRename() {
    const trimmed = draft.trim();
    setEditing(false);
    if (trimmed && trimmed !== title) onRename(trimmed);
  }

  return (
    <SidebarMenuSubItem className="group/terminal -mr-6">
      {editing ? (
        <input
          ref={inputRef}
          className="h-7 w-full min-w-0 rounded-md border border-input bg-background px-2 text-xs outline-none"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onPointerDown={(e) => e.stopPropagation()}
          onBlur={commitRename}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter") commitRename();
            if (e.key === "Escape") {
              setDraft(title);
              setEditing(false);
            }
          }}
        />
      ) : (
        <SidebarMenuSubButton
          className={cn(
            "h-7 w-full min-w-0 rounded-r-none",
            notification === "unread" && !isActive ? "pr-24" : "pr-12",
          )}
          isActive={isActive}
          onClick={onClick}
          onDoubleClick={(e) => {
            e.stopPropagation();
            setEditing(true);
          }}
        >
          {notification === "loading" && (
            <BrailleSpinner
              tone="orange"
              label="Loading"
              className="shrink-0 text-sm"
            />
          )}
          {notification === "unread" && (
            <span
              className="shrink-0 rounded-full bg-blue-100 px-1.5 py-0.5 text-[10px] font-medium text-blue-600 dark:bg-blue-900/40 dark:text-blue-400"
              title="Needs Review"
            >
              !
            </span>
          )}
          {agentSessionId ? (
            <Bot
              className="h-3 w-3 shrink-0 text-violet-500 dark:text-violet-400"
              aria-label="Agent terminal"
            />
          ) : (
            <SquareTerminal className="h-3 w-3 shrink-0 text-muted-foreground" />
          )}
          {worktreePath && (
            <Tooltip>
              <TooltipTrigger asChild>
                <span
                  className="inline-flex shrink-0 items-center text-muted-foreground"
                  onClick={(e) => e.stopPropagation()}
                >
                  <GitBranch className="h-3 w-3" />
                </span>
              </TooltipTrigger>
              <TooltipContent
                side="right"
                align="center"
                sideOffset={4}
                className="z-[1000] w-80 max-w-[min(24rem,calc(100vw-1rem))]"
              >
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="font-medium">
                      Worktree
                      {worktreeBranch ? `: ${worktreeBranch}` : ""}
                    </div>
                    <div className="whitespace-normal break-all font-mono text-[10px] opacity-80">
                      {worktreePath}
                    </div>
                  </div>
                  {worktreeBranch && (
                    <CopyBranchButton branch={worktreeBranch} />
                  )}
                </div>
              </TooltipContent>
            </Tooltip>
          )}
          <span className="flex-1 truncate text-xs">{title || "shell"}</span>
        </SidebarMenuSubButton>
      )}

      {/* Right-side status badge — fades out on hover. Loading uses the
       *  inline braille spinner (same as ThreadItem running state). */}
      {!editing && notification !== "loading" && (
        <span
          className={cn(
            "pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded-full px-1.5 py-0.5 text-[10px] font-medium transition-opacity group-hover/terminal:opacity-0",
            notification === "unread" &&
              "bg-blue-100 text-blue-600 dark:bg-blue-900/40 dark:text-blue-400",
            notification === "done" && !isActive &&
              "bg-green-100 text-green-600 dark:bg-green-900/40 dark:text-green-400",
            ((!notification && !isActive) ||
              (notification === "done" && isActive)) &&
              "text-muted-foreground",
          )}
        >
          {notification === "unread" && "Needs Review"}
          {notification === "done" && !isActive && "Done"}
        </span>
      )}

      {/* Actions — keep the thread-style overflow pattern, but expose
       * the two common terminal-specific actions inline. */}
      {!editing && (
        <div
          className="absolute right-1 top-1/2 flex -translate-y-1/2 items-center gap-0.5 opacity-0 transition-opacity group-hover/terminal:opacity-100 has-[[data-state=open]]:opacity-100"
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            title="Pop out"
            aria-label="Pop out"
            className="inline-flex h-5 w-5 items-center justify-center rounded-md text-sidebar-foreground outline-none hover:bg-sidebar-accent"
            onClick={onPopout}
          >
            <ExternalLink className="h-3 w-3" />
          </button>
          <button
            type="button"
            title="Close terminal"
            aria-label="Close terminal"
            className="inline-flex h-5 w-5 items-center justify-center rounded-md text-sidebar-foreground outline-none hover:bg-sidebar-accent"
            onClick={onClose}
          >
            <X className="h-3 w-3" />
          </button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="inline-flex h-5 w-5 items-center justify-center rounded-md text-sidebar-foreground outline-none hover:bg-sidebar-accent"
              >
                <EllipsisVertical className="h-3 w-3" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="min-w-36">
              <DropdownMenuItem variant="destructive" onClick={onClose}>
                <Trash2 className="mr-2 h-3.5 w-3.5" />
                Delete
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}
    </SidebarMenuSubItem>
  );
}
