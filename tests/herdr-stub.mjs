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

// Records every exec invocation ({ cmd, args }) so tests can assert on argv shapes
// (e.g. the Windows atomicSwapDir script) even when the binary cannot run here.
export const execCalls = [];

// Test-only canned responses keyed by full argv ("gh auth token"), consulted before
// failCommands and real execution — lets tests simulate `gh` returning a login token
// without needing one on the runner.
export const execResponses = new Map();

export async function exec(cmd, args = [], opts = {}) {
  execCalls.push({ cmd, args: [...args] });
  const responseKey = [cmd, ...args].join(" ");
  if (execResponses.has(responseKey)) {
    return { code: 0, stdout: "", stderr: "", ...execResponses.get(responseKey) };
  }
  if (failCommands.has(cmd)) {
    // The runtime rejects when it can't start a program — injected misses must throw too,
    // so fallback paths that rely on rejection (checkModHealth's missing-CLI detection)
    // behave here exactly as they do in production.
    throw new Error(`${cmd}: command not found (injected)`);
  }
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, opts);
    return { code: 0, stdout, stderr };
  } catch (err) {
    if (typeof err?.code === "string" && ["ENOENT", "EACCES", "EPERM"].includes(err.code)) {
      // Spawn failure — mirror the runtime's reject-on-unstartable contract.
      throw new Error(`${cmd}: cannot start (${err.code})`);
    }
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

let platformOverride = null;

/** Test-only: force the platform herdr's window() reports (null restores detection). */
export function setPlatformOverride(platform) {
  platformOverride = platform;
}

export function window() {
  if (platformOverride) return { platform: platformOverride };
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