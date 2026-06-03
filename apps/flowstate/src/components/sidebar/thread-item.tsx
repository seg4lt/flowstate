import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  Check,
  Copy,
  EllipsisVertical,
  GitBranch,
  Sparkles,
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
import { useApp } from "@/stores/app-store";
import { prefetchSession } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { BrailleSpinner } from "../chat/braille-spinner";
import { toneForMode } from "@/lib/mode-tone";
import {
  ACTIVE_BRAILLE_CURSOR,
  activeThreadRowClasses,
  brailleCursorToneClass,
} from "@/lib/thread-sidebar-selection";
import { toast } from "@/hooks/use-toast";

function formatTimeAgo(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return `${days}d`;
}

interface ThreadItemProps {
  sessionId: string;
  title: string;
  updatedAt: string;
  isActive: boolean;
  /** Set on threads tied to a git worktree project. Drives the small
   *  branch-icon indicator before the title + its hover tooltip. Null
   *  for main-project threads. */
  worktreeBranch?: string | null;
  worktreePath?: string | null;
  /** True while the session has an in-flight turn. Renders a small
   *  spinner next to the title so the user can see at a glance which
   *  threads are working without having to open them. */
  running: boolean;
  /** True when the agent has paused mid-turn and is actively waiting
   *  on the user — a permission prompt, an AskUserQuestion, or an
   *  ExitPlanMode plan approval. Distinct from `running`: a thread
   *  can be running without awaiting input (model is generating)
   *  and can briefly be awaiting input without being running (in
   *  the gap between a turn ending and a new one starting, though
   *  that's rare). Drives the "Need Response" badge. */
  awaitingInput: boolean;
  /** True when the most recent turn finished while the user was on
   *  a different screen / thread. The store clears this the moment
   *  the user activates the thread, so the badge naturally
   *  disappears on click. Always false on the active thread. */
  pendingDone: boolean;
  /** When another row in the same project is selected, fade this row. */
  dimmed?: boolean;
  onClick: () => void;
}

export function ThreadItem({
  sessionId,
  title,
  updatedAt,
  isActive,
  worktreeBranch = null,
  worktreePath = null,
  running,
  awaitingInput,
  pendingDone,
  dimmed = false,
  onClick,
}: ThreadItemProps) {
  const { state, send, renameSession } = useApp();
  const queryClient = useQueryClient();
  const [editing, setEditing] = React.useState(false);
  const [draft, setDraft] = React.useState(title);
  const inputRef = React.useRef<HTMLInputElement>(null);

  // Tint the running-spinner by the session's *live* composer mode —
  // same source chat-view's WorkingIndicator uses — so a mid-turn
  // plan↔bypass↔auto↔accept flip recolours the sidebar immediately.
  // The map is populated by chat-view on mount and on every toggle;
  // for sessions the user hasn't opened yet the entry is absent and
  // `toneForMode(undefined)` falls back to "neutral" (the muted
  // baseline for default / accept_edits), which matches what the
  // WorkingIndicator would show.
  const spinnerTone = toneForMode(state.permissionModeBySession.get(sessionId));
  // Prefetch the session cache on the *earliest* signal the user is
  // about to land here:
  //   - onMouseEnter:   pointer hover is the most common case; a
  //                     few hundred ms of hover usually covers the
  //                     `load_session` round-trip.
  //   - onFocus:        keyboard nav (Tab / arrow keys through the
  //                     sidebar) never fires mouseenter, so without
  //                     this branch keyboard users always pay full
  //                     cold-cache cost on Enter.
  //   - onPointerDown:  fast clicks where the cursor enters the row
  //                     and presses inside one frame — mouseenter
  //                     and mousedown can fire in the same tick, so
  //                     a worst-case pointer-down still gives the
  //                     prefetch a head start over the click itself.
  // tanstack query dedupes repeated prefetches and skips entirely
  // when the cache is already warm, so this is a no-op on re-entry
  // or on the active thread.
  const handlePrefetch = React.useCallback(() => {
    prefetchSession(queryClient, sessionId);
  }, [queryClient, sessionId]);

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
    if (trimmed && trimmed !== title) {
      void renameSession(sessionId, trimmed);
    }
  }

  return (
    <SidebarMenuSubItem
      className="group/thread -mr-6"
      onMouseEnter={handlePrefetch}
      onFocus={handlePrefetch}
      onPointerDown={handlePrefetch}
    >
      {editing ? (
        <input
          ref={inputRef}
          className="h-7 w-full min-w-0 rounded-md border border-input bg-background px-2 text-xs outline-none"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          // Keep pointer / keyboard events inside the rename input
          // from bubbling up to the ancestor SortableProject wrapper
          // in app-sidebar.tsx. Without this, a drag-select past the
          // PointerSensor's 6px distance — or pressing Space/Enter
          // while typing — picks up the parent project via dnd-kit's
          // KeyboardSensor and starts a reorder. Editing should
          // never activate a drag.
          onPointerDown={(e) => e.stopPropagation()}
          onBlur={commitRename}
          onKeyDown={(e) => {
            // Stop every key from reaching the SortableProject
            // wrapper's onKeyDown (dnd-kit KeyboardSensor activates
            // on Space/Enter; typing a literal space into the title
            // would otherwise pick the project up).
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
            "h-7 w-full min-w-0",
            isActive && activeThreadRowClasses(),
            dimmed && "opacity-50 hover:opacity-95",
            // pr-12 leaves room for the absolute hover-buttons (~46px)
            // and the short "12m" timestamp. The "Need Response" chip
            // is much wider (~90px), so when it's visible we bump the
            // padding to pr-24 to keep it from overlapping the title.
            // Active threads never show "Need Response" so they stay
            // on the compact pr-12.
            awaitingInput && !isActive ? "pr-24" : "pr-12",
          )}
          isActive={isActive}
          onClick={onClick}
          onDoubleClick={(e) => {
            e.stopPropagation();
            setEditing(true);
          }}
        >
          {isActive && !running && (
            <span
              aria-hidden
              className={cn(
                "shrink-0 font-mono text-sm leading-none tabular-nums",
                brailleCursorToneClass(spinnerTone),
              )}
            >
              {ACTIVE_BRAILLE_CURSOR}
            </span>
          )}
          {running && (
            <BrailleSpinner
              tone={spinnerTone}
              label="Running"
              className="shrink-0 text-sm"
            />
          )}
          {state.sessionLinks.get(sessionId) && (
            <Tooltip>
              <TooltipTrigger asChild>
                <span
                  className="inline-flex shrink-0 items-center text-purple-500"
                  onClick={(e) => e.stopPropagation()}
                >
                  <Sparkles className="h-3 w-3" />
                </span>
              </TooltipTrigger>
              <TooltipContent side="right" className="max-w-xs">
                {(() => {
                  const link = state.sessionLinks.get(sessionId)!;
                  const parent = state.sessions.get(link.fromSessionId);
                  const parentLabel =
                    state.sessionDisplay.get(link.fromSessionId)?.title ||
                    parent?.sessionId.slice(0, 8) ||
                    "another session";
                  return (
                    <div className="space-y-0.5">
                      <div className="font-medium">
                        {link.reason === "spawn"
                          ? "Spawned by agent"
                          : "Message from agent"}
                      </div>
                      <div className="text-[10px] opacity-80">
                        from {parentLabel}
                      </div>
                    </div>
                  );
                })()}
              </TooltipContent>
            </Tooltip>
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
                {/* Radix Tooltip content is hoverable by default
                 *  (TooltipProvider.disableHoverableContent is false),
                 *  so the nested copy button actually survives the
                 *  move from trigger → content. stopPropagation on the
                 *  button prevents the underlying thread row's
                 *  navigation click from firing when the user clicks
                 *  Copy.
                 *
                 *  Path uses break-all + whitespace-normal so long
                 *  paths wrap onto multiple lines instead of being
                 *  truncated — otherwise the user can't see the full
                 *  path and the copy button was getting visually
                 *  crowded out by the ellipsis. */}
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
          <span
            className={cn(
              "flex-1 truncate text-xs",
              isActive && "font-semibold text-foreground",
            )}
          >
            {title || "New thread"}
          </span>
        </SidebarMenuSubButton>
      )}

      {/* Right-side status chip — fades out on hover so the action
       *  buttons can take its place. Priority:
       *    1. agent is actively waiting on the user         → "Need Response" (blue)
       *    2. recently finished while user was elsewhere    → "Done"          (green)
       *    3. otherwise                                     → relative time
       *  Active threads always show the time — the user can already
       *  see what's happening in the message timeline so the badge
       *  would be redundant noise. Note that "Need Response" is NOT
       *  the same as "running" — it only fires when the agent has
       *  actually paused on a permission prompt / AskUserQuestion /
       *  ExitPlanMode, not while the model is generating. */}
      {!editing && (
        <span
          className={
            awaitingInput && !isActive
              ? "pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded-full bg-blue-100 px-1.5 py-0.5 text-[10px] font-medium text-blue-600 transition-opacity group-hover/thread:opacity-0 dark:bg-blue-900/40 dark:text-blue-400"
              : pendingDone && !isActive
                ? "pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded-full bg-green-100 px-1.5 py-0.5 text-[10px] font-medium text-green-600 transition-opacity group-hover/thread:opacity-0 dark:bg-green-900/40 dark:text-green-400"
                : cn(
                    "pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-[10px] text-muted-foreground transition-opacity group-hover/thread:opacity-0",
                    isActive && "opacity-30",
                  )
          }
        >
          {awaitingInput && !isActive
            ? "Need Response"
            : pendingDone && !isActive
              ? "Done"
              : formatTimeAgo(updatedAt)}
        </span>
      )}

      {/* Actions — fades in on hover, stays visible when dropdown is open */}
      {!editing && (
        <div
          className="absolute right-1 top-1/2 flex -translate-y-1/2 items-center gap-0.5 opacity-0 transition-opacity group-hover/thread:opacity-100 has-[[data-state=open]]:opacity-100"
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            title="Archive"
            className="inline-flex h-5 w-5 items-center justify-center rounded-md text-sidebar-foreground outline-none hover:bg-sidebar-accent"
            onClick={() =>
              send({ type: "archive_session", session_id: sessionId })
            }
          >
            <Archive className="h-3 w-3" />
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
            <DropdownMenuContent align="start" className="min-w-32">
              <DropdownMenuItem
                variant="destructive"
                onClick={() =>
                  send({ type: "delete_session", session_id: sessionId })
                }
              >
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

/**
 * Small copy affordance rendered inside the branch tooltip. Writes the
 * branch name to the clipboard and briefly swaps the icon to a check
 * so the user gets immediate confirmation — the toast is a secondary
 * cue in case the tooltip is already dismissed by the time they look.
 *
 * stopPropagation on pointer + click keeps the surrounding thread row
 * from firing its navigation handler when the user clicks Copy.
 */
export function CopyBranchButton({ branch }: { branch: string }) {
  const [copied, setCopied] = React.useState(false);
  const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  React.useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);
  return (
    <button
      type="button"
      aria-label="Copy branch name"
      title="Copy branch name"
      className="-mr-1 -mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-sm text-background/80 outline-none hover:bg-background/10 hover:text-background focus-visible:ring-1 focus-visible:ring-background/40"
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        e.preventDefault();
        void navigator.clipboard
          .writeText(branch)
          .then(() => {
            setCopied(true);
            if (timerRef.current) clearTimeout(timerRef.current);
            timerRef.current = setTimeout(() => setCopied(false), 1200);
            toast({
              description: `Copied branch "${branch}"`,
              duration: 1500,
            });
          })
          .catch(() => {
            toast({
              description: "Couldn't copy branch name",
              duration: 1500,
            });
          });
      }}
    >
      {copied ? (
        <Check className="h-3 w-3" />
      ) : (
        <Copy className="h-3 w-3" />
      )}
    </button>
  );
}
