import * as React from "react";
import { MultiFileDiff } from "@pierre/diffs/react";
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Maximize2,
  Minimize2,
  RefreshCw,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { getGitDiffFile, type GitFileContents } from "@/lib/api";
import type { DiffStreamStatus } from "@/lib/git-diff-stream";
import type { AggregatedFileDiff } from "@/lib/session-diff";
import { useTheme } from "@/hooks/use-theme";
import { hashContent } from "@/lib/content-hash";
import { useEnsurePierrePoolActive } from "@/lib/pierre-pool-controller";
import { DiffCommentOverlay } from "./diff-comment-overlay";

export type DiffStyle = "split" | "unified";

// Any file with more than this many changed lines starts collapsed
// so opening the panel on a huge session doesn't fire off a bunch
// of heavy renders. Users can click the header to expand a
// collapsed file; small files stay expanded by default.
const LARGE_FILE_LINE_THRESHOLD = 500;

interface DiffPanelProps {
  projectPath: string | null;
  /** Active session id. Drives the pending review-comment store — when
   *  null (transient pre-persist states) the comment overlay renders
   *  passthrough so any accidental "+" click can't orphan a comment. */
  sessionId: string | null;
  diffs: AggregatedFileDiff[];
  // Bumped by ChatView whenever the on-disk state may have changed
  // (turn_completed, panel toggle, etc.). Per-file cache entries
  // tagged with an older refreshKey are considered stale and
  // refetched when the section is visible.
  refreshKey: number;
  // Streaming lifecycle from `useStreamedGitDiffSummary`. While
  // `"streaming"`, per-file numstat may still be landing — rows
  // whose additions/deletions are both 0 render a muted placeholder
  // instead of `+0/−0` so users don't think the file is unchanged.
  streamStatus: DiffStreamStatus;
  style: DiffStyle;
  onStyleChange: (s: DiffStyle) => void;
  onClose: () => void;
  isFullscreen: boolean;
  onToggleFullscreen: () => void;
  /** Manual refresh — re-runs the streamed git diff summary and
   *  invalidates per-file content cache via `refreshKey`. */
  onRefresh?: () => void;
  /** Open a changed file in the built-in code editor. Omitted when
   *  no editor surface is available (caller hides the button). */
  onOpenFile?: (path: string) => void;
}

// Content hashes are computed once at fetch time and baked into the
// cache entry so <DiffBody>'s `cacheKey` is content-addressed, not
// refreshKey-scoped. This matters because `refreshKey` bumps on
// every `turn_completed` even if the file didn't actually change —
// scoping cacheKey by refreshKey would invalidate the @pierre/diffs
// LRU on every turn and force re-tokenization of every visible file
// once per turn. Hashing the contents means: same bytes → same key
// → LRU hit → no re-tokenize. The fetch still runs (we don't know
// if contents changed without refetching), but the expensive Shiki
// tokenize + Myers diff are skipped when bytes are unchanged.
type CacheEntry =
  | { kind: "loading"; refreshKey: number }
  | {
      kind: "ready";
      contents: GitFileContents;
      beforeHash: string;
      afterHash: string;
      refreshKey: number;
      refreshingKey?: number;
      staleError?: string;
    }
  | { kind: "error"; message: string; refreshKey: number };

interface ScrollAnchor {
  path: string | null;
  offsetTop: number;
  scrollTop: number;
  pathIndex: number;
  paths: string[];
}

function captureScrollAnchor(scroller: HTMLElement | null): ScrollAnchor | null {
  if (!scroller) return null;
  const paths = Array.from(
    scroller.querySelectorAll<HTMLElement>("section[data-diff-path]"),
  );
  const scrollerRect = scroller.getBoundingClientRect();
  const firstVisible = paths.find((section) => {
    const rect = section.getBoundingClientRect();
    return rect.bottom > scrollerRect.top + 1 && rect.top < scrollerRect.bottom;
  });
  if (!firstVisible) {
    return {
      path: null,
      offsetTop: 0,
      scrollTop: scroller.scrollTop,
      pathIndex: -1,
      paths: paths.map((section) => section.dataset.diffPath ?? ""),
    };
  }
  return {
    path: firstVisible.dataset.diffPath ?? null,
    offsetTop: firstVisible.getBoundingClientRect().top - scrollerRect.top,
    scrollTop: scroller.scrollTop,
    pathIndex: paths.indexOf(firstVisible),
    paths: paths.map((section) => section.dataset.diffPath ?? ""),
  };
}

function findSectionByPath(
  scroller: HTMLElement,
  path: string,
): HTMLElement | null {
  return (
    Array.from(
      scroller.querySelectorAll<HTMLElement>("section[data-diff-path]"),
    ).find((section) => section.dataset.diffPath === path) ?? null
  );
}

function findFallbackAnchorSection(
  scroller: HTMLElement,
  anchor: ScrollAnchor,
): HTMLElement | null {
  const sections = Array.from(
    scroller.querySelectorAll<HTMLElement>("section[data-diff-path]"),
  );
  if (sections.length === 0) return null;
  const currentPaths = new Set(
    sections.map((section) => section.dataset.diffPath ?? ""),
  );
  for (let i = anchor.pathIndex + 1; i < anchor.paths.length; i++) {
    const path = anchor.paths[i];
    if (currentPaths.has(path)) return findSectionByPath(scroller, path);
  }
  for (let i = anchor.pathIndex - 1; i >= 0; i--) {
    const path = anchor.paths[i];
    if (currentPaths.has(path)) return findSectionByPath(scroller, path);
  }
  return sections[Math.min(Math.max(anchor.pathIndex, 0), sections.length - 1)];
}

function restoreScrollAnchor(
  scroller: HTMLElement | null,
  anchor: ScrollAnchor | null,
): void {
  if (!scroller || !anchor) return;
  const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  if (!anchor.path) {
    scroller.scrollTop = Math.min(anchor.scrollTop, maxScrollTop);
    return;
  }
  const section =
    findSectionByPath(scroller, anchor.path) ??
    findFallbackAnchorSection(scroller, anchor);
  if (!section) {
    scroller.scrollTop = Math.min(anchor.scrollTop, maxScrollTop);
    return;
  }
  const scrollerRect = scroller.getBoundingClientRect();
  const sectionRect = section.getBoundingClientRect();
  const delta = sectionRect.top - scrollerRect.top - anchor.offsetTop;
  scroller.scrollTop = Math.min(
    Math.max(0, scroller.scrollTop + delta),
    maxScrollTop,
  );
}

// All-files-expanded layout with lazy mounting:
//   * Every changed file shows up immediately as a sticky header
//     with path + line stats (cheap — no content fetch, no Shiki).
//   * Each file's <MultiFileDiff> body mounts only when its section
//     scrolls into the viewport, via IntersectionObserver. Once
//     mounted, it stays mounted (cached).
//   * First few files are visible on initial render, so IO fires
//     immediately and they start loading right away. Files further
//     down only mount when the user actually scrolls to them.
//   * Content fetches are cached per-path and tagged with the
//     parent's `refreshKey`; a refresh invalidates entries below
//     the new key so visible sections refetch automatically.
export function DiffPanel({
  projectPath,
  sessionId,
  diffs,
  refreshKey,
  streamStatus,
  style,
  onStyleChange,
  onClose,
  isFullscreen,
  onToggleFullscreen,
  onRefresh,
  onOpenFile,
}: DiffPanelProps) {
  // Participate in the Pierre worker-pool lifecycle: wake the pool
  // if it was killed during long idle, and keep it alive while this
  // panel is mounted. See pierre-pool-controller.tsx.
  useEnsurePierrePoolActive();

  // Cache lives in a ref so mutations don't force re-renders of the
  // whole tree. `cacheVersion` state triggers the re-render we DO
  // want when a particular entry changes status. Crucially,
  // cacheVersion is NOT a dep of `ensureLoaded` so bumping it
  // doesn't recreate the callback and cascade re-renders everywhere.
  const cacheRef = React.useRef<Map<string, CacheEntry>>(new Map());
  const [cacheVersion, setCacheVersion] = React.useState(0);
  const bumpCacheVersion = React.useCallback(
    () => setCacheVersion((v) => v + 1),
    [],
  );
  const scrollRootRef = React.useRef<HTMLDivElement | null>(null);
  const pendingAnchorRef = React.useRef<ScrollAnchor | null>(null);
  const captureCurrentAnchor = React.useCallback(() => {
    pendingAnchorRef.current = captureScrollAnchor(scrollRootRef.current);
  }, []);

  // Stable-ish fetch entry point. Identity changes only when
  // `projectPath` or `refreshKey` changes, which is exactly when we
  // want visible FileSections to re-run their effect and possibly
  // refetch. Entries whose refreshKey < current are treated as stale.
  const ensureLoaded = React.useCallback(
    (path: string) => {
      if (!projectPath) return;
      const existing = cacheRef.current.get(path);
      if (
        existing &&
        existing.refreshKey === refreshKey &&
        existing.kind !== "error"
      ) {
        return;
      }
      if (existing?.kind === "ready") {
        if (existing.refreshingKey === refreshKey) return;
        cacheRef.current.set(path, {
          ...existing,
          refreshingKey: refreshKey,
          staleError: undefined,
        });
        // Keep the ready diff mounted while refreshing. The re-render only
        // records refresh state; it does not collapse content to a spinner.
        bumpCacheVersion();
      } else {
        cacheRef.current.set(path, { kind: "loading", refreshKey });
        bumpCacheVersion();
      }

      getGitDiffFile(projectPath, path)
        .then((contents) => {
          // If the refreshKey moved on while the fetch was in
          // flight, a newer ensureLoaded has already taken over —
          // drop the stale result rather than clobbering it.
          const current = cacheRef.current.get(path);
          if (current?.kind === "loading" && current.refreshKey !== refreshKey) {
            return;
          }
          if (
            current?.kind === "ready" &&
            current.refreshKey !== refreshKey &&
            current.refreshingKey !== refreshKey
          ) {
            return;
          }
          cacheRef.current.set(path, {
            kind: "ready",
            contents,
            // Hash once per fetch (not per render) so DiffBody's
            // cacheKey derivation is a cheap string concat. If
            // contents are unchanged since the last fetch, these
            // hashes match the prior entry's and the
            // @pierre/diffs LRU short-circuits tokenize.
            beforeHash: hashContent(contents.before),
            afterHash: hashContent(contents.after),
            refreshKey,
          });
          bumpCacheVersion();
        })
        .catch((err) => {
          const current = cacheRef.current.get(path);
          if (current?.kind === "loading" && current.refreshKey !== refreshKey) {
            return;
          }
          if (
            current?.kind === "ready" &&
            current.refreshKey !== refreshKey &&
            current.refreshingKey !== refreshKey
          ) {
            return;
          }
          if (current?.kind === "ready") {
            cacheRef.current.set(path, {
              ...current,
              refreshingKey: undefined,
              staleError: String(err),
            });
            bumpCacheVersion();
            return;
          }
          cacheRef.current.set(path, {
            kind: "error",
            message: String(err),
            refreshKey,
          });
          bumpCacheVersion();
        });
    },
    [projectPath, refreshKey, bumpCacheVersion],
  );

  const fileCount = diffs.length;
  const isStreaming = streamStatus === "streaming";
  const pathSignature = React.useMemo(
    () => diffs.map((diff) => diff.path).join("\0"),
    [diffs],
  );

  React.useLayoutEffect(() => {
    restoreScrollAnchor(scrollRootRef.current, pendingAnchorRef.current);
    pendingAnchorRef.current = null;
    return () => {
      pendingAnchorRef.current = captureScrollAnchor(scrollRootRef.current);
    };
  }, [pathSignature, cacheVersion]);

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden">
      <header className="flex h-10 min-w-0 shrink-0 items-center gap-2 border-b border-border bg-background/80 px-2">
        <span className="min-w-0 truncate text-[11px] font-medium">
          {fileCount} {fileCount === 1 ? "file" : "files"} changed
        </span>
        {isStreaming && (
          <span
            className="min-w-0 truncate text-[10px] text-muted-foreground"
            title="Streaming line counts from git…"
          >
            · scanning…
          </span>
        )}

        <div className="ml-auto flex shrink-0 items-center gap-1">
          <div
            role="tablist"
            aria-label="Diff layout"
            className="flex items-center rounded-md border border-border p-0.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={style === "split"}
              onClick={() => onStyleChange("split")}
              className={
                "rounded px-2 py-0.5 text-[10px] font-medium transition-colors " +
                (style === "split"
                  ? "bg-muted text-foreground"
                  : "text-muted-foreground hover:text-foreground")
              }
            >
              Split
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={style === "unified"}
              onClick={() => onStyleChange("unified")}
              className={
                "rounded px-2 py-0.5 text-[10px] font-medium transition-colors " +
                (style === "unified"
                  ? "bg-muted text-foreground"
                  : "text-muted-foreground hover:text-foreground")
              }
            >
              Unified
            </button>
          </div>
          {onRefresh && (
            <Button
              variant="ghost"
              size="icon-xs"
              onClick={onRefresh}
              aria-label="Refresh diff"
              title="Refresh diff"
            >
              <RefreshCw className="h-3 w-3" />
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon-xs"
            onClick={onToggleFullscreen}
            aria-label={isFullscreen ? "Exit fullscreen" : "Enter fullscreen"}
            title={isFullscreen ? "Exit fullscreen" : "Enter fullscreen"}
          >
            {isFullscreen ? (
              <Minimize2 className="h-3 w-3" />
            ) : (
              <Maximize2 className="h-3 w-3" />
            )}
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            onClick={onClose}
            aria-label="Close diff panel"
          >
            <X className="h-3 w-3" />
          </Button>
        </div>
      </header>

      <div
        ref={scrollRootRef}
        className="min-h-0 min-w-0 flex-1 overflow-auto"
        onScroll={captureCurrentAnchor}
      >
        {fileCount === 0 ? (
          <div className="flex h-full items-center justify-center px-4 text-center text-xs text-muted-foreground">
            No changes in this session yet.
          </div>
        ) : (
          diffs.map((d) => (
            <FileSection
              key={d.path}
              diff={d}
              state={cacheRef.current.get(d.path)}
              ensureLoaded={ensureLoaded}
              style={style}
              countsPending={isStreaming && d.additions === 0 && d.deletions === 0}
              sessionId={sessionId}
              onOpenFile={onOpenFile}
            />
          ))
        )}
      </div>
    </div>
  );
}

interface FileSectionProps {
  diff: AggregatedFileDiff;
  state: CacheEntry | undefined;
  ensureLoaded: (path: string) => void;
  style: DiffStyle;
  // True while the streamed subscription is still populating
  // numstat for this file — render a placeholder `+…/−…` badge
  // instead of the literal `+0/−0` so users can tell the counts
  // are in-flight, not that the file is actually unchanged.
  countsPending: boolean;
  /** Forwarded to DiffCommentOverlay so hover / selection
   *  "+" triggers attach to the right session's pending-comment list.
   *  `null` disables the overlay (renders passthrough). */
  sessionId: string | null;
  onOpenFile?: (path: string) => void;
}

// Each file section watches its own visibility via IntersectionObserver.
// Once it's been seen, it stays "mounted" (hasBeenVisible flips and
// never goes back) so scrolling away doesn't throw away the rendered
// diff — users expect scroll-back to be instant.
//
// Wrapped in React.memo so chat-side re-renders that don't actually
// change this section's props (most of them) don't recompute or
// re-tokenize anything.
const FileSection = React.memo(function FileSection({
  diff,
  state,
  ensureLoaded,
  style,
  countsPending,
  sessionId,
  onOpenFile,
}: FileSectionProps) {
  const sectionRef = React.useRef<HTMLElement>(null);
  const [hasBeenVisible, setHasBeenVisible] = React.useState(false);
  const changedLines = diff.additions + diff.deletions;

  // Per-file collapse toggle. Default is "expanded" for small files
  // and "collapsed" for anything past the threshold, so opening the
  // panel doesn't fire off big renders behind the user's back.
  // `useState(() => …)` initializes once per mount; afterwards the
  // user's click is the only thing that moves it.
  const [collapsed, setCollapsed] = React.useState<boolean>(
    () => changedLines > LARGE_FILE_LINE_THRESHOLD,
  );

  React.useEffect(() => {
    if (hasBeenVisible) return;
    const el = sectionRef.current;
    if (!el) return;

    // Use the window viewport as root — the diff panel's internal
    // scroll area shifts each section's window coordinates, so a
    // viewport-rooted observer still fires at the right time
    // without us having to plumb a scrollRoot ref through.
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        setHasBeenVisible(true);
        observer.disconnect();
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasBeenVisible]);

  // Kick off (or refresh) the fetch any time the section is both
  // visible AND expanded — no point paying the Tauri IPC cost for
  // a file the user has collapsed. `ensureLoaded` identity also
  // changes when the parent bumps refreshKey, so already-mounted
  // expanded files refetch on every `turn_completed`.
  React.useEffect(() => {
    if (!hasBeenVisible) return;
    if (collapsed) return;
    ensureLoaded(diff.path);
  }, [hasBeenVisible, collapsed, ensureLoaded, diff.path]);

  const toggleCollapsed = React.useCallback(() => {
    setCollapsed((c) => !c);
  }, []);

  return (
    // data-diff-path is read by DiffCommentOverlay when resolving
    // which file a hovered line / selection belongs to. Keeping it
    // on the outermost <section> means nested lookups only walk up
    // a shallow tree (line element → section) regardless of how
    // many wrappers @pierre/diffs inserts internally.
      <section
        ref={sectionRef}
        className="min-w-0 border-b border-border/50"
        data-diff-path={diff.path}
      >
      <div className="sticky top-0 z-10 flex min-w-0 w-full items-center gap-2 border-b border-border/40 bg-background/95 px-2 py-1.5 backdrop-blur">
        {onOpenFile && (
          <Button
            variant="outline"
            size="xs"
            onClick={() => onOpenFile(diff.path)}
            title={`Open ${diff.path}`}
          >
            <ExternalLink className="h-3 w-3" />
            Open
          </Button>
        )}
        <button
          type="button"
          onClick={toggleCollapsed}
          aria-expanded={!collapsed}
          className="flex min-w-0 flex-1 items-center gap-2 text-left hover:opacity-80"
          title={diff.path}
        >
          {collapsed ? (
            <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
          )}
          <span className="min-w-0 flex-1 truncate font-mono text-[11px]">{diff.path}</span>
          <span className="shrink-0 tabular-nums text-[10px]">
            {countsPending ? (
              <span className="text-muted-foreground">+… −…</span>
            ) : (
              <>
                <span className="text-green-600 dark:text-green-400">
                  +{diff.additions}
                </span>
                {" "}
                <span className="text-red-600 dark:text-red-400">
                  −{diff.deletions}
                </span>
              </>
            )}
          </span>
        </button>
      </div>
      {!collapsed && (
        <DiffCommentOverlay
          sessionId={sessionId}
          surface="diff"
          pathAttr="data-diff-path"
        >
          <DiffBody
            path={diff.path}
            state={state}
            style={style}
            hasBeenVisible={hasBeenVisible}
          />
        </DiffCommentOverlay>
      )}
    </section>
  );
});

interface DiffBodyProps {
  path: string;
  state: CacheEntry | undefined;
  style: DiffStyle;
  hasBeenVisible: boolean;
}

// Placeholder height when a file hasn't been seen yet. Gives the
// section enough vertical presence for IntersectionObserver to
// fire even though the real MultiFileDiff isn't mounted.
const UNMOUNTED_PLACEHOLDER_HEIGHT = 120;

// Memoized so an unrelated parent re-render that doesn't change
// path/state/style/visibility (which is most of them) doesn't blow
// away the mounted MultiFileDiff. This is what keeps the surrounding
// chat UI responsive while the diff pane is open.
const DiffBody = React.memo(function DiffBody({
  path,
  state,
  style,
  hasBeenVisible,
}: DiffBodyProps) {
  const { resolvedTheme } = useTheme();
  if (!hasBeenVisible) {
    return (
      <div
        aria-hidden
        style={{ minHeight: UNMOUNTED_PLACEHOLDER_HEIGHT }}
        className="border-t border-transparent"
      />
    );
  }
  if (!state || state.kind === "loading") {
    return (
      <div
        style={{ minHeight: UNMOUNTED_PLACEHOLDER_HEIGHT }}
        className="flex items-center justify-center text-[11px] text-muted-foreground"
      >
        Loading diff…
      </div>
    );
  }
  if (state.kind === "error") {
    return (
      <div
        style={{ minHeight: UNMOUNTED_PLACEHOLDER_HEIGHT }}
        className="flex items-center justify-center px-3 text-center text-[11px] text-destructive"
      >
        Failed to load diff: {state.message}
      </div>
    );
  }
  // cacheKey is what makes the @pierre/diffs LRU actually do its
  // job — without it, `getFileResultCache` returns undefined and
  // every mount re-tokenizes from scratch.
  //
  // Content-hashed (not refreshKey-scoped) so the cache survives
  // across refresh bumps whenever the underlying bytes haven't
  // actually changed. Previous keying on `::refreshKey::` threw
  // away every cached tokenization on every chat `turn_completed`,
  // even for files untouched by that turn — which is exactly the
  // "every highlight takes a second" behavior. Keying on the
  // djb2 hash of contents means a bump that doesn't mutate file X
  // re-uses X's prior AST and the tokenize cost disappears.
  // Path is still in the key so two different files with
  // identical contents (rare, but e.g. empty init.py stubs) get
  // their own cache entries and keep their own line numbers.
  return (
    <MultiFileDiff
      key={`${path}::${style}`}
      oldFile={{
        name: path,
        contents: state.contents.before,
        cacheKey: `${path}::${state.beforeHash}::before`,
      }}
      newFile={{
        name: path,
        contents: state.contents.after,
        cacheKey: `${path}::${state.afterHash}::after`,
      }}
      options={{
        diffStyle: style,
        theme: { dark: "pierre-dark", light: "pierre-light" },
        themeType: resolvedTheme,
        diffIndicators: "classic",
        disableFileHeader: true,
        overflow: "scroll",
        // Skip character-level intra-line diffing on very long
        // lines (minified JS, lockfile rows, …) — the underlying
        // algorithm is O(N*M) in line length.
        maxLineDiffLength: 2_000,
        // Skip Shiki tokenisation on absurdly long lines; the
        // diff still renders, just as plain text for that line.
        tokenizeMaxLineLength: 5_000,
      }}
    />
  );
});
