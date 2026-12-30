#!/usr/bin/env node
import { run } from "./cli-main.js";
import { CliError, unavailable } from "./cli-public.js";

const args = process.argv.slice(2);
const json = args.includes("--json");
run(args)
  .then((result) => {
    process.stdout.write((json ? JSON.stringify(result.data) : result.text) + "\n");
  })
  .catch((cause: unknown) => {
    const { code, message } = cause instanceof CliError ? cause : unavailable();
    process.stderr.write((json ? JSON.stringify({ code, message }) : message) + "\n");
    process.exitCode = code;
  });
