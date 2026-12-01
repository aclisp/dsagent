import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

const html = readFileSync(new URL("../static/chat.html", import.meta.url), "utf8");
const script = readFileSync(new URL("../static/chat-theme.js", import.meta.url), "utf8");
const storageKey = "dscode.chat.theme";

function bootTheme(osDark: boolean, stored = new Map<string, string>()) {
  const scheme = Object.assign(new EventTarget(), { matches: osDark });
  const root = { dataset: {} as Record<string, string> };
  const themeColor = { content: "#ffffff" };
  const attributes = new Map<string, string>();
  const button = Object.assign(new EventTarget(), { setAttribute: attributes.set.bind(attributes) });
  const document = Object.assign(new EventTarget(), {
    documentElement: root,
    querySelector: () => themeColor,
    getElementById: () => button,
  });
  runInNewContext(script, {
    document, window: { matchMedia: () => scheme },
    localStorage: {
      getItem(key: string) { return stored.get(key) ?? null; },
      setItem(key: string, value: string) { stored.set(key, value); },
      removeItem(key: string) { stored.delete(key); },
    },
  });
  return {
    ready: () => document.dispatchEvent(new Event("DOMContentLoaded")),
    toggle: () => button.dispatchEvent(new Event("click")),
    switchOs(dark: boolean) { scheme.matches = dark; scheme.dispatchEvent(new Event("change")); },
    appearance: () => [root.dataset.themeMode, root.dataset.theme, themeColor.content],
    buttonLabel: () => attributes.get("aria-label"),
  };
}

it("applies the system theme before the stylesheet and keeps the system icon on OS changes", () => {
  expect(html).toMatch(/<script src="\/chat-theme\.js"><\/script>[\s\S]*?<link rel="stylesheet" href="\/chat\.css">/);
  expect(html).not.toMatch(/<script\b[^>]*>\s*[^\s<]/);
  const page = bootTheme(true);
  expect(page.appearance()).toEqual(["system", "dark", "#101010"]);
  page.ready();
  expect(page.buttonLabel()).toBe("外观：跟随系统，切换到浅色");
  page.switchOs(false);
  expect(page.appearance()).toEqual(["system", "light", "#ffffff"]);
});

it("cycles system, light and dark, persists manual overrides and resumes following the OS", () => {
  const stored = new Map<string, string>();
  const page = bootTheme(true, stored);
  page.ready();
  page.toggle();
  expect(page.appearance()).toEqual(["light", "light", "#ffffff"]);
  expect(stored.get(storageKey)).toBe("light");
  page.toggle();
  page.switchOs(false);
  expect(page.appearance()).toEqual(["dark", "dark", "#101010"]);
  expect(page.buttonLabel()).toBe("外观：深色，切换到跟随系统");

  const refreshed = bootTheme(false, stored);
  expect(refreshed.appearance()).toEqual(["dark", "dark", "#101010"]);
  refreshed.ready();
  refreshed.toggle();
  expect(stored.has(storageKey)).toBe(false);
  expect(refreshed.appearance()).toEqual(["system", "light", "#ffffff"]);
  refreshed.switchOs(true);
  expect(refreshed.appearance()).toEqual(["system", "dark", "#101010"]);
});
