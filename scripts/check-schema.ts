/**
 * Schema and default drift check -- a hard guardrail that runs on every verify.
 *
 * The JSON schema (toolprune.schema.json) and the code (src/policy.ts) must agree: a schema
 * that advertises different defaults than the code enforces is a documentation bug that ships
 * silently. This script fails the build when they drift.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { DEFAULT_THRESHOLDS, validatePolicy } from "../src/policy.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const schema = JSON.parse(readFileSync(join(root, "toolprune.schema.json"), "utf8")) as {
  properties?: Record<string, { default?: unknown; enum?: string[]; additionalProperties?: boolean }>;
  additionalProperties?: boolean;
};

const failures: string[] = [];
const check = (ok: boolean, message: string) => {
  if (!ok) failures.push(message);
};

check(schema.additionalProperties === false, "schema root must be additionalProperties:false (strict)");
check(
  schema.properties?.mode?.enum !== undefined &&
    JSON.stringify([...(schema.properties.mode.enum as string[])].sort()) ===
      JSON.stringify(["auto", "off", "propose"]),
  "schema mode enum must be auto/propose/off",
);
check(schema.properties?.mode?.default === "auto", "schema mode default must be auto");

const thresholds = schema.properties?.thresholds as
  | { additionalProperties?: boolean; properties?: Record<string, { default?: unknown }> }
  | undefined;
check(thresholds?.additionalProperties === false, "schema thresholds must be additionalProperties:false");
for (const [key, value] of Object.entries(DEFAULT_THRESHOLDS)) {
  const declared = thresholds?.properties?.[key]?.default;
  check(declared === value, `schema threshold default for ${key} must equal code default (${value}), got ${String(declared)}`);
}

// The code's validator must accept the schema's own example shapes.
try {
  validatePolicy({ mode: "auto", enforce: [], protected: [], thresholds: {} });
} catch (cause) {
  failures.push(`validatePolicy must accept an empty-thresholds policy: ${String(cause)}`);
}

if (failures.length > 0) {
  console.error("schema drift:");
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("schema and code defaults agree");