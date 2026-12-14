// Minimal stand-in for the modules the Herdr runtime injects as "herdr".
// Only the exports actually imported by mods/modman/{sources,store}.js are provided.
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// Test-only fault injection: command names that exec() refuses to run, simulating
// missing binaries without emptying PATH (which would also break the swap shell).
export const failCommands = new Set();

export async function exec(cmd, args = [], opts = {}) {
  if (failCommands.has(cmd)) {
    return { code: 127, stdout: "", stderr: `${cmd}: command not found (injected)` };
  }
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

// Mirrors the runtime contract: write only if the file still matches `expected`
// (null = create-new); reject on a stale snapshot; replace atomically.
export async function writeTextFile(path, text, expected) {
  let current = null;
  try {
    current = await fs.readFile(path, "utf8");
  } catch {
    current = null;
  }
  if (current !== (expected ?? null)) {
    throw new Error(`stale snapshot: ${path} no longer matches the expected content`);
  }
  const tmp = `${path}.tmp-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  await fs.writeFile(tmp, text);
  await fs.rename(tmp, path);
  return null;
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