import { useCallback, useEffect, useState } from "react";

export type Theme = "light" | "dark";
/** What the user picked in Settings; "system" follows the operating system. */
export type ThemePreference = Theme | "system";

const STORAGE_KEY = "theme";
const DARK_QUERY = "(prefers-color-scheme: dark)";

function savedTheme(): Theme | null {
  try {
    const value = localStorage.getItem(STORAGE_KEY);
    return value === "light" || value === "dark" ? value : null;
  } catch {
    return null;
  }
}

function systemTheme(): Theme {
  return typeof matchMedia === "function" && matchMedia(DARK_QUERY).matches ? "dark" : "light";
}

/** Reads the current theme: the saved choice, otherwise the system setting. */
export function currentTheme(): Theme {
  return savedTheme() ?? systemTheme();
}

/**
 * The active theme and the user's preference. A light or dark choice is saved and set as
 * data-theme on <html>; "system" clears both, so tokens.css follows prefers-color-scheme.
 * index.html applies the saved choice before first paint so the page does not flash.
 */
export function useTheme() {
  const [preference, setPreferenceState] = useState<ThemePreference>(() => savedTheme() ?? "system");
  const [system, setSystem] = useState<Theme>(systemTheme);

  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const query = matchMedia(DARK_QUERY);
    const onChange = () => setSystem(systemTheme());
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);

  const setPreference = useCallback((next: ThemePreference) => {
    setPreferenceState(next);
    try {
      if (next === "system") localStorage.removeItem(STORAGE_KEY);
      else localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // Storage blocked: the choice lasts for this page load only.
    }
    if (next === "system") delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = next;
  }, []);

  const theme: Theme = preference === "system" ? system : preference;
  const toggle = useCallback(() => setPreference(theme === "dark" ? "light" : "dark"), [setPreference, theme]);

  return { theme, preference, setPreference, toggle };
}
