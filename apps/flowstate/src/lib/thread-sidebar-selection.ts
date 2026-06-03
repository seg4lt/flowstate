import type { SpinnerTone } from "@/components/chat/braille-spinner";

/** Static braille cell — the "cursor" on the active row when idle. */
export const ACTIVE_BRAILLE_CURSOR = "⠿";

/** Chat threads — one violet wash (not tied to permission mode). */
export function activeThreadRowClasses(): string {
  return "!font-medium rounded-sm border border-violet-500/30 !bg-violet-500/10 text-sidebar-foreground dark:border-violet-400/25 dark:!bg-violet-400/12";
}

/** Terminals — warm stone fill so they read apart from chat. */
export function activeTerminalRowClasses(): string {
  return "!font-medium rounded-sm border border-stone-500/35 !bg-stone-500/12 text-sidebar-foreground dark:border-stone-400/30 dark:!bg-stone-400/10";
}

/** Mode still tints the braille cursor / running spinner only. */
export function brailleCursorToneClass(tone: SpinnerTone): string {
  switch (tone) {
    case "blue":
      return "text-blue-600 dark:text-blue-400";
    case "orange":
      return "text-orange-600 dark:text-orange-400";
    case "green":
      return "text-green-600 dark:text-green-400";
    default:
      return "text-violet-600 dark:text-violet-400";
  }
}
