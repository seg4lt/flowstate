import * as React from "react";

import {
  parseCustomEditorCommands,
  readCustomEditorCommandsRaw,
} from "@/lib/defaults-settings";

export interface EditorChoice {
  id: string;
  label: string;
  command: string;
}

export const KNOWN_EDITORS: EditorChoice[] = [
  { id: "zed", label: "Zed", command: "zed" },
  { id: "vscode", label: "VS Code", command: "code" },
  { id: "idea", label: "IntelliJ IDEA", command: "idea" },
];

export const DEFAULT_EDITOR_KEY = "flowstate:default-editor";
export const CUSTOM_EDITOR_COMMANDS_CHANGED_EVENT =
  "flowstate:custom-editor-commands-changed";

export function loadDefaultEditorId(): string | null {
  try {
    return window.localStorage.getItem(DEFAULT_EDITOR_KEY);
  } catch {
    return null;
  }
}

export function saveDefaultEditorId(id: string): void {
  try {
    window.localStorage.setItem(DEFAULT_EDITOR_KEY, id);
  } catch {
    /* storage may be unavailable */
  }
}

function choicesFromCustomCommands(commands: string[]): EditorChoice[] {
  const knownCommands = new Set(KNOWN_EDITORS.map((editor) => editor.command));
  const seen = new Set<string>();
  return commands
    .filter((command) => {
      if (knownCommands.has(command) || seen.has(command)) return false;
      seen.add(command);
      return true;
    })
    .map((command) => ({
      id: `custom:${command}`,
      label: command,
      command,
    }));
}

export function useEditorChoices(): EditorChoice[] {
  const [customCommands, setCustomCommands] = React.useState<string[]>([]);

  React.useEffect(() => {
    let cancelled = false;

    async function load() {
      const raw = await readCustomEditorCommandsRaw();
      if (!cancelled) {
        setCustomCommands(parseCustomEditorCommands(raw));
      }
    }

    void load();
    window.addEventListener(CUSTOM_EDITOR_COMMANDS_CHANGED_EVENT, load);
    return () => {
      cancelled = true;
      window.removeEventListener(CUSTOM_EDITOR_COMMANDS_CHANGED_EVENT, load);
    };
  }, []);

  return React.useMemo(
    () => [...KNOWN_EDITORS, ...choicesFromCustomCommands(customCommands)],
    [customCommands],
  );
}
