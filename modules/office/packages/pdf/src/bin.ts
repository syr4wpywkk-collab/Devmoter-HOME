#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { runCli } from "./cli.js";

const code = await runCli(process.argv.slice(2), {
  readFile: (p) => readFile(p),
  writeFile: (p, data) => writeFile(p, data),
  stdout: (l) => console.log(l),
  stderr: (l) => console.error(l),
});
process.exitCode = code;
