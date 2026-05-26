import * as React from "react";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { toast } from "@/hooks/use-toast";

async function writeClipboardText(text: string): Promise<void> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // WKWebView can deny async clipboard writes outside narrow browser
      // gesture rules; fall through to Tauri's native clipboard plugin.
    }
  }
  await writeText(text);
}

/**
 * Single point of truth for copy-to-clipboard in the chat UI. Wraps
 * clipboard writes with a toast on success/failure so
 * callers never have to duplicate that plumbing. Returning a
 * stable callback (via useCallback) keeps memo'd components from
 * re-rendering when the hook is used as a prop.
 */
export function useCopy() {
  return React.useCallback(async (text: string, label = "Copied") => {
    try {
      await writeClipboardText(text);
      toast({ title: label, duration: 1500 });
    } catch (err) {
      toast({
        title: "Copy failed",
        description: err instanceof Error ? err.message : String(err),
      });
    }
  }, []);
}
