import { expect, it } from "vitest";
import { findAlignmentProblems } from "../scripts/check-pi-alignment.mjs";

const upstream = [
  ["package.json", { devDependencies: { "@types/node": "22.19.19" } }],
  ["packages/coding-agent/package.json", {
    dependencies: { typebox: "1.3.27" },
    devDependencies: { vitest: "4.1.12" },
    peerDependencies: { ignored: "1.0.0" },
  }],
  ["packages/ai/package.json", { devDependencies: { typebox: "1.3.27" } }],
];

it("compares explicit dependencies across sections and resolves both kinds of catalogs", () => {
  const local = [
    ["package.json", {
      dependencies: { typebox: "catalog:", "@napi-rs/keyring": "2.1.2", ignored: "2.0.0" },
      devDependencies: { "@types/node": "catalog:tools" },
      optionalDependencies: { vitest: "1.0.0" },
    }],
    ["packages/core/package.json", { dependencies: { vitest: "4.1.12" } }],
  ];
  const catalogs = { default: { typebox: "1.3.27" }, tools: { "@types/node": "22.19.19" } };
  expect(findAlignmentProblems(local, upstream, catalogs)).toEqual([]);
});

it("reports all mismatches with the declaring file and the expected version", () => {
  const local = [
    ["package.json", { dependencies: { typebox: "catalog:" } }],
    ["packages/core/package.json", { devDependencies: { vitest: "^4.1.12", "@types/node": "catalog:tools" } }],
  ];
  expect(findAlignmentProblems(local, upstream, { default: { typebox: "1.3.26" } })).toEqual([
    "package.json (dependencies): typebox is 1.3.26; expected 1.3.27",
    "packages/core/package.json (devDependencies): vitest is ^4.1.12; expected 4.1.12",
    "packages/core/package.json (devDependencies): @types/node is missing from catalog:tools; expected 22.19.19",
  ]);
});

it("reports conflicting upstream versions once per shared dependency instead of guessing", () => {
  const local = [
    ["package.json", { dependencies: { typebox: "1.3.27" } }],
    ["packages/core/package.json", { devDependencies: { typebox: "1.3.28" } }],
  ];
  const conflicting = [
    ["package.json", { devDependencies: { typebox: "1.3.27", unrelated: "1.0.0" } }],
    ["packages/ai/package.json", { dependencies: { typebox: "1.3.28", unrelated: "2.0.0" } }],
  ];
  expect(findAlignmentProblems(local, conflicting, {})).toEqual([
    "typebox: pi declares conflicting versions: 1.3.27 in package.json (devDependencies), 1.3.28 in packages/ai/package.json (dependencies)",
  ]);
});
