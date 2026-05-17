import * as React from "react";
import { Copy, Trash2 } from "lucide-react";
import { CommentChip } from "@/components/chat/comment-chip";
import { Button } from "@/components/ui/button";
import {
  clearComments,
  removeComment,
  serializeCommentsAsPrefix,
  updateComment,
  useSessionComments,
} from "@/lib/diff-comments-store";
import { toast } from "@/hooks/use-toast";

/** Pending review-comment chips for terminal threads. Chat routes render
 *  the same chips above `ChatInput`; terminal routes have no composer,
 *  so this bar surfaces them while reviewing diff / code side panels. */
export function TerminalReviewCommentsBar({
  sessionId,
  showWhenEmpty = false,
}: {
  sessionId: string;
  /** When true, render a hint row even before the first comment lands. */
  showWhenEmpty?: boolean;
}) {
  const comments = useSessionComments(sessionId);

  const handleCopy = React.useCallback(async () => {
    const text = serializeCommentsAsPrefix(comments);
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      toast({ description: "Review comments copied", duration: 2000 });
    } catch {
      toast({
        description: "Could not copy review comments",
        duration: 3000,
      });
    }
  }, [comments]);

  const handleClear = React.useCallback(() => {
    clearComments(sessionId);
  }, [sessionId]);

  if (comments.length === 0) {
    if (!showWhenEmpty) return null;
    return (
      <div
        className="terminal-chrome shrink-0 border-t border-border bg-background px-3 py-2 text-[11px] text-muted-foreground"
      >
        Hover a line in the diff and click{" "}
        <span className="font-medium text-foreground">+</span> to add a review
        comment.
      </div>
    );
  }

  return (
    <div
      className="terminal-chrome shrink-0 border-t border-border bg-background px-3 py-2"
    >
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-muted-foreground">
          Review comments ({comments.length})
        </span>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={() => void handleCopy()}
            title="Copy review block to clipboard"
          >
            <Copy className="h-3 w-3" />
            Copy
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={handleClear}
            title="Remove all review comments"
          >
            <Trash2 className="h-3 w-3" />
            Clear
          </Button>
        </div>
      </div>
      <div className="flex max-h-20 flex-wrap gap-1 overflow-y-auto">
        {comments.map((c) => (
          <CommentChip
            key={c.id}
            comment={c}
            onUpdate={(text) => updateComment(sessionId, c.id, text)}
            onRemove={() => removeComment(sessionId, c.id)}
          />
        ))}
      </div>
    </div>
  );
}
