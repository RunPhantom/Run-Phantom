#!/usr/bin/env bun
import { checkEvaluation } from "../src/evaluations/cli-check";

process.exitCode = await checkEvaluation(process.argv.slice(2), "bun scripts/check-evaluation.ts");
