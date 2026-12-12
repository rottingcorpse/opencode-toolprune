#!/usr/bin/env node
/**
 * The CLI entry: `opencode-toolprune <command>`. Kept this thin so `src/cli.ts` stays
 * importable by tests without side effects.
 */
import { run } from "../src/cli.ts";

process.exitCode = run(process.argv.slice(2));