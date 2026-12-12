import { registerHooks } from "node:module";

// Replace only the OS keyring boundary; DSCode and Pi run unmodified in the CLI.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier !== "@napi-rs/keyring") return nextResolve(specifier, context);
    return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(`
      import { existsSync, readFileSync, writeFileSync } from "node:fs";
      const fixturePath = process.env.DSCODE_TEST_KEYRING_FILE;
      export class Entry {
        constructor(service, account) {
          this.matches = service === "ai.aclisp.dscode" && account === "deepseek";
        }
        getPassword() {
          if (!this.matches) return null;
          if (fixturePath) return existsSync(fixturePath) ? readFileSync(fixturePath, "utf8") : null;
          return JSON.stringify({ type: "api_key", key: "keyring-only-test-key" });
        }
        setPassword(value) {
          if (!this.matches || !fixturePath) throw new Error("Unexpected keyring write");
          writeFileSync(fixturePath, value);
        }
      }
    `)}` };
  },
});
