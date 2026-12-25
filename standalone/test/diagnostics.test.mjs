import { expect, it, vi } from "vitest";
import { reportWarnings } from "../diagnostics.mjs";

it("recognizes a reviewed call site once per target and reports every warning", () => {
  const warn = vi.fn();
  const position = { file: "C:\\repo\\node_modules\\debug\\src\\node.js", line: 32, column: 32, lineText: "require('supports-color')" };
  const known = { level: "warn", message: "TS100151: missing supports-color", position };
  reportWarnings([
    known, known,
    { ...known, message: "TS100999: new diagnostic" },
    { ...known, position: { ...position, file: "other-debug/src/node.js" } },
    { ...known, position: { ...position, lineText: "require('other')" } },
    { level: "warn", message: "no source location" },
    { level: "info", message: "not a warning" },
  ], "windows-x64 AOT", warn);
  expect(warn).toHaveBeenCalledTimes(7);
  expect(warn).toHaveBeenNthCalledWith(1, "[windows-x64 AOT] known warning: debug/src/node.js:32:32 TS100151: missing supports-color");
  expect(warn).toHaveBeenCalledWith("[windows-x64 AOT] UNEXPECTED warning: no source location");
  expect(warn).toHaveBeenLastCalledWith("[windows-x64 AOT] Bun warnings: 1 known, 5 unexpected");
  reportWarnings([known], "linux-x64 AOT", warn);
  expect(warn).toHaveBeenLastCalledWith("[linux-x64 AOT] Bun warnings: 1 known, 0 unexpected");
});
