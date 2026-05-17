import { listen } from "@tauri-apps/api/event";
import * as React from "react";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ThemePreference = "light" | "dark" | "system";
export type ResolvedTheme = "light" | "dark";

interface ThemeContextValue {
  /** What the user explicitly chose (persisted to localStorage). */
  preference: ThemePreference;
  /** The theme actually in effect — "system" is resolved to light or dark. */
  resolvedTheme: ResolvedTheme;
  /** Update the preference. Persists to localStorage and syncs the DOM. */
  setTheme: (pref: ThemePreference) => void;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const THEME_KEY = "flowstate:theme";
const DEFAULT_THEME: ThemePreference = "system";
const LIGHT_MQL = "(prefers-color-scheme: light)";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function readStoredPreference(): ThemePreference {
  if (typeof window === "undefined") return DEFAULT_THEME;
  const raw = window.localStorage.getItem(THEME_KEY);
  if (raw === "light" || raw === "dark" || raw === "system") return raw;
  return DEFAULT_THEME;
}

function getSystemTheme(): ResolvedTheme {
  if (typeof window === "undefined") return "dark";
  return window.matchMedia(LIGHT_MQL).matches ? "light" : "dark";
}

/** Apply or remove the `.dark` class on <html>. */
function syncDOM(resolved: ResolvedTheme) {
  const root = document.documentElement;
  if (resolved === "dark") {
    root.classList.add("dark");
  } else {
    root.classList.remove("dark");
  }
}

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

const ThemeContext = React.createContext<ThemeContextValue | null>(null);

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [preference, setPreference] = React.useState<ThemePreference>(readStoredPreference);
  const [systemTheme, setSystemTheme] = React.useState<ResolvedTheme>(() =>
    getSystemTheme(),
  );

  const resolvedTheme: ResolvedTheme =
    preference === "system" ? systemTheme : preference;

  // Sync the DOM class whenever the resolved theme changes.
  React.useEffect(() => {
    syncDOM(resolvedTheme);
    document.documentElement.style.colorScheme = resolvedTheme;
  }, [resolvedTheme]);

  // When preference is "system", follow macOS light/dark live. WKWebView does
  // not fire prefers-color-scheme change events — tauri://theme-changed is the
  // primary signal (same as zen-tools). matchMedia is kept as a fallback.
  React.useEffect(() => {
    let unlisten: (() => void) | undefined;
    void listen<string>("tauri://theme-changed", (event) => {
      setSystemTheme(event.payload === "dark" ? "dark" : "light");
    })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {
        /* non-Tauri env */
      });
    return () => unlisten?.();
  }, []);

  React.useEffect(() => {
    const mql = window.matchMedia(LIGHT_MQL);
    const onChange = () => {
      setSystemTheme(mql.matches ? "light" : "dark");
    };
    onChange();
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  const setTheme = React.useCallback((pref: ThemePreference) => {
    setPreference(pref);
    window.localStorage.setItem(THEME_KEY, pref);
  }, []);

  const value = React.useMemo<ThemeContextValue>(
    () => ({ preference, resolvedTheme, setTheme }),
    [preference, resolvedTheme, setTheme],
  );

  return (
    <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
  );
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

export function useTheme(): ThemeContextValue {
  const ctx = React.useContext(ThemeContext);
  if (!ctx) {
    throw new Error("useTheme must be used within a <ThemeProvider>");
  }
  return ctx;
}
