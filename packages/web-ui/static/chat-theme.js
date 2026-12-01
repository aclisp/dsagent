// Runs before chat.css so the correct theme is present on the first paint.
(() => {
  const storageKey = "dscode.chat.theme";
  const modes = ["system", "light", "dark"];
  const labels = { system: "跟随系统", light: "浅色", dark: "深色" };
  const scheme = window.matchMedia("(prefers-color-scheme: dark)");
  const root = document.documentElement;
  const themeColor = document.querySelector('meta[name="theme-color"]');
  let mode = "system";
  try {
    const saved = localStorage.getItem(storageKey);
    if (modes.includes(saved)) mode = saved;
  } catch { /* Appearance still works without storage. */ }

  function applyTheme() {
    const dark = mode === "dark" || (mode === "system" && scheme.matches);
    root.dataset.theme = dark ? "dark" : "light";
    root.dataset.themeMode = mode;
    themeColor.content = dark ? "#101010" : "#ffffff";
  }

  applyTheme();
  scheme.addEventListener("change", () => {
    if (mode === "system") applyTheme();
  });

  document.addEventListener("DOMContentLoaded", () => {
    const button = document.getElementById("theme-toggle");
    const nextMode = () => modes[(modes.indexOf(mode) + 1) % modes.length];
    const labelButton = () => button.setAttribute("aria-label", `外观：${labels[mode]}，切换到${labels[nextMode()]}`);
    labelButton();
    button.addEventListener("click", () => {
      mode = nextMode();
      try {
        if (mode === "system") localStorage.removeItem(storageKey);
        else localStorage.setItem(storageKey, mode);
      } catch { /* Keep the choice for this page. */ }
      applyTheme();
      labelButton();
    });
  }, { once: true });
})();
