// Minimal stand-in for the modules the Herdr runtime injects as "herdr".
// Only the exports actually imported by mods/modman/{sources,store}.js are provided.
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export async function exec(cmd, args = [], opts = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, opts);
    return { code: 0, stdout, stderr };
  } catch (err) {
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? String(err.message ?? err),
    };
  }
}

let testHome = null;
export function appHome() {
  if (!testHome) {
    testHome = process.env.HERDR_MODMAN_TEST_HOME || mkdtempSync(join(tmpdir(), "modman-test-"));
  }
  return testHome;
}

export async function readTextFile(path) {
  try {
    return await fs.readFile(path, "utf8");
  } catch {
    return null;
  }
}

export function window() {
  return { platform: process.platform === "win32" ? "windows" : "macos" };
}

export const home = appHome;
export const notify = () => {};
export const shared = {};

// Records run(command, args) dispatches so tests can assert on them. The real
// runtime's run() is fire-and-forget and returns null.
export const runCalls = [];
export function run(name, args) {
  runCalls.push({ name, args });
  return null;
}