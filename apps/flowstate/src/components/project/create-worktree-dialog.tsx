import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Cloud, Download, GitBranch, Loader2 } from "lucide-react";

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { createGitWorktree, gitFetchAll, type GitWorktree } from "@/lib/api";
import { gitBranchListQueryOptions } from "@/lib/queries";
import { readWorktreeBasePath } from "@/lib/worktree-settings";
import { deriveWorktreePath } from "@/lib/worktree-utils";
import { cn } from "@/lib/utils";
import { toast } from "@/hooks/use-toast";

const BRANCH_SUGGESTION_LIMIT = 8;

type BranchSuggestionItem = {
  name: string;
  label: string;
  kind: "local" | "remote";
};

function remoteLocalBranchName(ref: string): string {
  const slash = ref.indexOf("/");
  return slash >= 0 ? ref.slice(slash + 1) : ref;
}

function branchMatchScore(haystack: string, query: string): number | null {
  const h = haystack.toLowerCase();
  const q = query.toLowerCase();
  if (!q) return 0;
  if (h === q) return 0;
  if (h.startsWith(q)) return 1;
  if (h.includes(q)) return 2;
  return null;
}

function buildBranchSuggestions(
  branchData: { local: string[]; remote: string[] },
  query: string,
  limit: number,
): { items: BranchSuggestionItem[]; total: number } {
  const seen = new Set<string>();
  const ranked: Array<BranchSuggestionItem & { score: number }> = [];
  const q = query.trim();
  const localPool = q
    ? branchData.local
    : [...branchData.local].sort((a, b) => a.localeCompare(b));
  // When browsing with an empty query, show local branches only —
  // remotes appear once the user types to filter.
  const remotePool = q ? branchData.remote : [];

  const consider = (
    name: string,
    label: string,
    kind: "local" | "remote",
    score: number,
  ) => {
    if (seen.has(name)) return;
    seen.add(name);
    ranked.push({ name, label, kind, score });
  };

  for (const local of localPool) {
    const score = branchMatchScore(local, q);
    if (score === null) continue;
    consider(local, local, "local", score);
  }
  for (const remote of remotePool) {
    const localName = remoteLocalBranchName(remote);
    const score = Math.min(
      branchMatchScore(remote, q) ?? 99,
      branchMatchScore(localName, q) ?? 99,
    );
    if (score === 99) continue;
    consider(localName, remote, "remote", score + (q ? 0 : 1));
  }

  ranked.sort((a, b) => {
    if (a.score !== b.score) return a.score - b.score;
    if (a.kind !== b.kind) return a.kind === "local" ? -1 : 1;
    return a.label.localeCompare(b.label);
  });

  const items = ranked.slice(0, limit).map(({ score: _score, ...item }) => item);
  return { items, total: ranked.length };
}

function HighlightedBranchLabel({
  label,
  query,
}: {
  label: string;
  query: string;
}) {
  if (!query) {
    return <span className="truncate font-mono text-xs">{label}</span>;
  }
  const lower = label.toLowerCase();
  const q = query.toLowerCase();
  const idx = lower.indexOf(q);
  if (idx < 0) {
    return <span className="truncate font-mono text-xs">{label}</span>;
  }
  return (
    <span className="truncate font-mono text-xs">
      {label.slice(0, idx)}
      <span className="rounded-sm bg-primary/15 text-foreground">
        {label.slice(idx, idx + query.length)}
      </span>
      {label.slice(idx + query.length)}
    </span>
  );
}

function BranchSuggestionsList({
  items,
  total,
  query,
  selectedIndex,
  onHover,
  onSelect,
}: {
  items: BranchSuggestionItem[];
  total: number;
  query: string;
  selectedIndex: number;
  onHover: (index: number) => void;
  onSelect: (item: BranchSuggestionItem) => void;
}) {
  const listRef = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const row = list.querySelector<HTMLElement>(
      `[data-suggestion-index="${selectedIndex}"]`,
    );
    row?.scrollIntoView({ block: "nearest" });
  }, [selectedIndex]);

  return (
    <div
      ref={listRef}
      id="wt-branch-suggestions"
      role="listbox"
      className="absolute inset-x-0 top-full z-50 mt-1 max-h-48 overflow-y-auto rounded-lg border border-border bg-popover p-1 shadow-md"
    >
      {items.map((item, i) => (
        <div
          key={`${item.kind}-${item.label}`}
          data-suggestion-index={i}
          role="option"
          aria-selected={i === selectedIndex}
          onMouseEnter={() => onHover(i)}
          onMouseDown={(e) => {
            e.preventDefault();
            onSelect(item);
          }}
          className={cn(
            "flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left",
            i === selectedIndex
              ? "bg-accent text-accent-foreground"
              : "text-popover-foreground hover:bg-accent/50",
          )}
        >
          {item.kind === "local" ? (
            <GitBranch className="h-3.5 w-3.5 shrink-0 opacity-70" />
          ) : (
            <Cloud className="h-3.5 w-3.5 shrink-0 opacity-70" />
          )}
          <span className="min-w-0 flex-1">
            <HighlightedBranchLabel label={item.label} query={query} />
          </span>
          <span
            className={cn(
              "shrink-0 rounded px-1.5 py-0.5 text-[9px] font-medium uppercase tracking-wide",
              i === selectedIndex
                ? "bg-background/20 text-accent-foreground"
                : "bg-muted text-muted-foreground",
            )}
          >
            {item.kind}
          </span>
        </div>
      ))}
      <div className="mt-1 flex items-center justify-between gap-2 border-t border-border/50 px-2 pt-1 text-[10px] text-muted-foreground/70">
        <span>↑↓ navigate · Enter to select</span>
        {total > items.length && (
          <span className="tabular-nums">
            +{total - items.length} more — keep typing
          </span>
        )}
      </div>
    </div>
  );
}

interface CreateWorktreeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Filesystem path of the parent (main) project. */
  projectPath: string;
  /** Current branch — used as base_ref when creating a new branch. */
  currentBranch: string;
  /** Called after successful creation with the new worktree entry. */
  onCreated: (wt: GitWorktree) => void;
  /** Pre-fill the branch name field. When set, the branch field is
   *  treated as "touched" so auto-fill from name won't overwrite it. */
  initialBranchName?: string;
  /** Pre-fill the "checkout existing branch" toggle. */
  initialCheckoutExisting?: boolean;
}

export function CreateWorktreeDialog({
  open,
  onOpenChange,
  projectPath,
  currentBranch,
  onCreated,
  initialBranchName,
  initialCheckoutExisting,
}: CreateWorktreeDialogProps) {
  const queryClient = useQueryClient();

  const [name, setName] = React.useState("");
  const [branchName, setBranchName] = React.useState("");
  const [branchTouched, setBranchTouched] = React.useState(false);
  const [checkoutExisting, setCheckoutExisting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [branchFocused, setBranchFocused] = React.useState(false);
  const [suggestionsDismissed, setSuggestionsDismissed] = React.useState(false);
  const [suggestionIndex, setSuggestionIndex] = React.useState(0);
  const branchInputRef = React.useRef<HTMLInputElement>(null);

  const branchListQuery = useQuery({
    ...gitBranchListQueryOptions(projectPath),
    enabled: open && !!projectPath,
  });

  // Reset form state whenever the dialog opens, applying initial
  // values when provided (e.g. opened from a branch row).
  React.useEffect(() => {
    if (open) {
      setName("");
      setBranchName(initialBranchName ?? "");
      setBranchTouched(!!initialBranchName);
      setCheckoutExisting(initialCheckoutExisting ?? false);
      setError(null);
      setBranchFocused(false);
      setSuggestionsDismissed(false);
      setSuggestionIndex(0);
    }
  }, [open, initialBranchName, initialCheckoutExisting]);

  // Auto-fill branch from name when the user hasn't manually edited
  // the branch field. Uses the same sanitization as deriveWorktreePath
  // so the folder and branch name stay in sync.
  const handleNameChange = React.useCallback(
    (value: string) => {
      setName(value);
      setError(null);
      if (!branchTouched) {
        setBranchName(value);
      }
    },
    [branchTouched],
  );

  const handleBranchChange = React.useCallback((value: string) => {
    setBranchName(value);
    setBranchTouched(true);
    setError(null);
    setSuggestionsDismissed(false);
  }, []);

  const acceptBranchSuggestion = React.useCallback(
    (item: BranchSuggestionItem) => {
      setBranchName(item.name);
      setBranchTouched(true);
      setCheckoutExisting(true);
      setError(null);
      setSuggestionsDismissed(true);
      branchInputRef.current?.focus();
    },
    [],
  );

  const trimmedName = name.trim();
  const trimmedBranch = branchName.trim();
  const branchData = branchListQuery.data;
  const branchExists = React.useMemo(() => {
    if (!branchData || !trimmedBranch) return false;
    return (
      branchData.local.includes(trimmedBranch) ||
      branchData.remote.some((ref) => {
        const localName = remoteLocalBranchName(ref);
        return ref === trimmedBranch || localName === trimmedBranch;
      })
    );
  }, [branchData, trimmedBranch]);
  const devBaseRef = React.useMemo(() => {
    if (!branchData) return "dev";
    if (branchData.local.includes("dev")) return "dev";
    const remoteDev = branchData.remote.find(
      (ref) => remoteLocalBranchName(ref) === "dev",
    );
    return remoteDev ?? "dev";
  }, [branchData]);
  const branchSuggestionResult = React.useMemo(() => {
    if (!branchData) return { items: [], total: 0 };
    return buildBranchSuggestions(
      branchData,
      trimmedBranch,
      BRANCH_SUGGESTION_LIMIT,
    );
  }, [branchData, trimmedBranch]);
  const branchSuggestions = branchSuggestionResult.items;
  const branchSuggestionTotal = branchSuggestionResult.total;

  React.useEffect(() => {
    setSuggestionIndex(0);
  }, [branchSuggestions.length, trimmedBranch]);

  const canSubmit =
    trimmedName.length > 0 &&
    trimmedBranch.length > 0 &&
    (checkoutExisting ? branchExists : !branchExists);

  const fetchMutation = useMutation({
    mutationFn: () => gitFetchAll(projectPath),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ["git", "branch-list", projectPath],
      });
      await branchListQuery.refetch();
      toast({
        description: "Fetched all remotes.",
        duration: 2500,
      });
    },
    onError: (err) => {
      setError(err instanceof Error ? err.message : String(err));
    },
  });

  const mutation = useMutation({
    mutationFn: async () => {
      // When checking out an existing branch, validate it exists first.
      if (checkoutExisting) {
        const branchData = await queryClient.ensureQueryData(
          gitBranchListQueryOptions(projectPath),
        );
        const existsLocal = branchData.local.includes(trimmedBranch);
        const existsRemote = branchData.remote.some((ref) => {
          const slash = ref.indexOf("/");
          const localName = slash >= 0 ? ref.slice(slash + 1) : ref;
          return ref === trimmedBranch || localName === trimmedBranch;
        });
        if (!existsLocal && !existsRemote) {
          throw new Error(
            `Branch "${trimmedBranch}" does not exist locally or on any remote.`,
          );
        }
      }

      const configuredBase = await readWorktreeBasePath();
      const wtPath = deriveWorktreePath(
        projectPath,
        trimmedName,
        configuredBase,
      );
      return createGitWorktree(
        projectPath,
        wtPath,
        trimmedBranch,
        checkoutExisting ? currentBranch : devBaseRef,
        checkoutExisting,
      );
    },
    onSuccess: (wt) => {
      queryClient.invalidateQueries({
        queryKey: ["git", "worktree-list", projectPath],
      });
      queryClient.invalidateQueries({
        queryKey: ["git", "branch-list", projectPath],
      });
      toast({
        title: checkoutExisting
          ? `Checked out worktree ${trimmedBranch}`
          : `Created worktree ${trimmedName}`,
        description: checkoutExisting
          ? wt.path
          : `Based off ${devBaseRef}`,
        duration: 2500,
      });
      onOpenChange(false);
      onCreated(wt);
    },
    onError: (err) => {
      setError(err instanceof Error ? err.message : String(err));
    },
  });

  const formBusy = mutation.isPending;
  const showBranchSuggestions =
    branchFocused &&
    !suggestionsDismissed &&
    branchSuggestions.length > 0 &&
    !formBusy;

  const handleBranchKeyDown = React.useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (!showBranchSuggestions) return;

      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSuggestionIndex((i) => (i + 1) % branchSuggestions.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSuggestionIndex(
          (i) => (i - 1 + branchSuggestions.length) % branchSuggestions.length,
        );
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        const pick = branchSuggestions[suggestionIndex];
        if (pick) {
          e.preventDefault();
          acceptBranchSuggestion(pick);
        }
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setSuggestionsDismissed(true);
      }
    },
    [
      acceptBranchSuggestion,
      branchSuggestions,
      showBranchSuggestions,
      suggestionIndex,
    ],
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Create worktree</DialogTitle>
          <DialogDescription>
            Create a new git worktree for this project.
          </DialogDescription>
        </DialogHeader>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (canSubmit && !mutation.isPending) {
              mutation.mutate();
            }
          }}
          className="flex flex-col gap-4"
        >
          <div className="flex flex-col gap-1.5">
            <label htmlFor="wt-name" className="text-xs font-medium">
              Name
            </label>
            <Input
              id="wt-name"
              placeholder="e.g. my-feature"
              value={name}
              onChange={(e) => handleNameChange(e.target.value)}
              autoFocus
              disabled={mutation.isPending}
            />
            <p className="text-[11px] text-muted-foreground">
              Used as the folder name for the worktree.
            </p>
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="wt-branch" className="text-xs font-medium">
                Branch name
              </label>
              {branchListQuery.isFetching && !fetchMutation.isPending && (
                <span className="text-[11px] text-muted-foreground">
                  Refreshing…
                </span>
              )}
            </div>
            <div className="flex gap-2">
              <div className="relative min-w-0 flex-1">
                <Input
                  ref={branchInputRef}
                  id="wt-branch"
                  placeholder="e.g. feature/my-feature"
                  value={branchName}
                  onChange={(e) => handleBranchChange(e.target.value)}
                  onKeyDown={handleBranchKeyDown}
                  onFocus={() => {
                    setBranchFocused(true);
                    setSuggestionsDismissed(false);
                  }}
                  onBlur={() => {
                    window.setTimeout(() => setBranchFocused(false), 150);
                  }}
                  disabled={formBusy}
                  role="combobox"
                  aria-expanded={showBranchSuggestions}
                  aria-controls="wt-branch-suggestions"
                  aria-autocomplete="list"
                />
                {showBranchSuggestions && (
                  <BranchSuggestionsList
                    items={branchSuggestions}
                    total={branchSuggestionTotal}
                    query={trimmedBranch}
                    selectedIndex={suggestionIndex}
                    onHover={setSuggestionIndex}
                    onSelect={acceptBranchSuggestion}
                  />
                )}
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="shrink-0 gap-1.5"
                onClick={() => fetchMutation.mutate()}
                disabled={formBusy || fetchMutation.isPending}
              >
                {fetchMutation.isPending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Download className="h-3.5 w-3.5" />
                )}
                Fetch
              </Button>
            </div>
            <p className="text-[11px] text-muted-foreground">
              {branchData
                ? "Type to filter branches, or focus the field to browse."
                : "Loading branches…"}
            </p>
          </div>

          <fieldset className="grid gap-2 sm:grid-cols-2">
            <legend className="sr-only">Worktree branch mode</legend>
            <button
              type="button"
              aria-pressed={checkoutExisting}
              className={cn(
                "relative rounded-md border p-2.5 text-left transition-colors",
                checkoutExisting
                  ? "border-primary bg-primary/5 ring-2 ring-primary/25"
                  : "border-border hover:border-muted-foreground/40 hover:bg-muted/30",
                (!branchExists || formBusy) &&
                  "cursor-not-allowed opacity-50 hover:border-border hover:bg-transparent",
              )}
              disabled={formBusy || !branchExists}
              onClick={() => {
                if (!branchExists) return;
                setCheckoutExisting(true);
                setError(null);
              }}
            >
              {checkoutExisting && (
                <Check
                  className="absolute top-2 right-2 h-3.5 w-3.5 text-primary"
                  aria-hidden
                />
              )}
              <span className="block text-xs font-medium">
                Use existing branch
              </span>
              <span className="mt-1 block text-[11px] leading-snug text-muted-foreground">
                Check out a branch that already exists locally or on a remote.
              </span>
            </button>
            <button
              type="button"
              aria-pressed={!checkoutExisting}
              className={cn(
                "relative rounded-md border p-2.5 text-left transition-colors",
                !checkoutExisting
                  ? "border-primary bg-primary/5 ring-2 ring-primary/25"
                  : "border-border hover:border-muted-foreground/40 hover:bg-muted/30",
                formBusy && "cursor-not-allowed opacity-50",
              )}
              disabled={formBusy}
              onClick={() => {
                setCheckoutExisting(false);
                setError(null);
              }}
            >
              {!checkoutExisting && (
                <Check
                  className="absolute top-2 right-2 h-3.5 w-3.5 text-primary"
                  aria-hidden
                />
              )}
              <span className="block text-xs font-medium">Create from dev</span>
              <span className="mt-1 block text-[11px] leading-snug text-muted-foreground">
                Create a new branch based off{" "}
                <span className="font-mono">{devBaseRef}</span>.
              </span>
            </button>
          </fieldset>
          {!checkoutExisting && branchExists && (
            <p className="-mt-2 rounded-md border border-amber-500/30 bg-amber-500/5 px-2 py-1.5 text-[11px] text-muted-foreground">
              <span className="font-medium text-foreground">
                Branch already exists.
              </span>{" "}
              Select “Use existing branch”, or pick a different name to create
              from <span className="font-mono">{devBaseRef}</span>.
            </p>
          )}

          {error && (
            <div className="rounded-md border border-destructive/30 bg-destructive/5 p-2 font-mono text-[11px] whitespace-pre-wrap text-destructive">
              {error}
            </div>
          )}
        </form>

        <DialogFooter>
          <Button
            variant="outline"
            size="sm"
            onClick={() => onOpenChange(false)}
            disabled={mutation.isPending}
          >
            Cancel
          </Button>
          <Button
            size="sm"
            disabled={!canSubmit || mutation.isPending}
            onClick={() => mutation.mutate()}
          >
            {mutation.isPending && (
              <Loader2 className="h-3 w-3 animate-spin" />
            )}
            {checkoutExisting ? "Checkout" : "Create"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
