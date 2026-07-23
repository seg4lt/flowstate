import * as React from "react";
import { Play } from "lucide-react";

import {
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import {
  readTerminalStartupCommands,
  TERMINAL_STARTUP_COMMANDS_CHANGED_EVENT,
  type TerminalStartupCommand,
} from "@/lib/defaults-settings";

interface TerminalQuickCommandItemsProps {
  onSelect: (entry: TerminalStartupCommand) => void;
}

/** Saved terminal commands rendered as direct launch actions. */
export function TerminalQuickCommandItems({
  onSelect,
}: TerminalQuickCommandItemsProps) {
  const [commands, setCommands] = React.useState<TerminalStartupCommand[]>([]);

  React.useEffect(() => {
    let cancelled = false;
    const reload = () => {
      void readTerminalStartupCommands().then((next) => {
        if (!cancelled) setCommands(next);
      });
    };
    reload();
    window.addEventListener(TERMINAL_STARTUP_COMMANDS_CHANGED_EVENT, reload);
    return () => {
      cancelled = true;
      window.removeEventListener(TERMINAL_STARTUP_COMMANDS_CHANGED_EVENT, reload);
    };
  }, []);

  if (commands.length === 0) return null;

  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuLabel className="text-xs text-muted-foreground">
        Quick commands
      </DropdownMenuLabel>
      {commands.map((entry) => (
        <DropdownMenuItem
          key={entry.id}
          onClick={() => onSelect(entry)}
          className="items-start"
        >
          <Play className="mr-2 mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0">
            <span className="block truncate">{entry.name}</span>
            <span className="block truncate font-mono text-[10px] text-muted-foreground">
              {entry.command}
            </span>
          </span>
        </DropdownMenuItem>
      ))}
    </>
  );
}
