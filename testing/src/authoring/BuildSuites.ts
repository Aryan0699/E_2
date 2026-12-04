import { readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { writeSuite, type SuiteSpec } from "./SuiteAdapter.js";

const SUITES_DIRECTORY = fileURLToPath(new URL("../../suites/", import.meta.url));
const AUTHORED_DIRECTORY = SUITES_DIRECTORY;
const OUTPUT_DIRECTORY = SUITES_DIRECTORY;

function isSuiteSpec(value: unknown): value is SuiteSpec {
  return typeof value === "object" && value !== null &&
    typeof (value as SuiteSpec).name === "string" &&
    (Array.isArray((value as SuiteSpec).tests) || Array.isArray((value as SuiteSpec).testCases));
}

export async function buildSuites(only?: string): Promise<string[]> {
  const files = (await readdir(AUTHORED_DIRECTORY))
    .filter((file) => file.endsWith(".suite.ts"))
    .filter((file) => only === undefined || file === `${only}.suite.ts`);
  if (files.length === 0) {
    throw new Error(only ? `No authored suite "${only}" in ${AUTHORED_DIRECTORY}.` : `No *.suite.ts files found.`);
  }

  const written: string[] = [];
  const problems: string[] = [];
  for (const file of files) {
    try {
      const module = (await import(pathToFileURL(path.join(AUTHORED_DIRECTORY, file)).href)) as { default?: unknown };
      if (!isSuiteSpec(module.default)) {
        throw new Error("must `export default defineSuite({ name, tests })` or `defineSuite({ name, testCases })`.");
      }
      written.push(await writeSuite(module.default, OUTPUT_DIRECTORY));
    } catch (error) {
      problems.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  for (const target of written) console.log(`[suite:build] wrote ${target}`);
  if (problems.length > 0) throw new Error(`Some suites failed:\n  ${problems.join("\n  ")}`);
  return written;
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (invokedDirectly) {
  buildSuites(process.argv[2]).catch((error: unknown) => {
    console.error(`[suite:build] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
