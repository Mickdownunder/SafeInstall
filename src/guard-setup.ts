import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { formatCommand } from "./output";
import { fileExists } from "./project-discovery";
import { findTrustContext } from "./trust-surface";
import type { CliReason, CliResult } from "./types";

/**
 * `safeinstall guard install` — writes project-level hook configuration so
 * AI coding agents cannot run raw package installs. Supports Claude Code
 * (`.claude/settings.json`, PreToolUse/Bash), Codex
 * (`.codex/hooks.json`, PreToolUse/Bash), and Cursor
 * (`.cursor/hooks.json`, beforeShellExecution).
 *
 * Merging is conservative: existing files are parsed, existing unrelated
 * hooks are preserved byte-for-byte in structure, and a file that cannot be
 * parsed is left untouched and reported as an error. Re-running is
 * idempotent — an existing SafeInstall guard entry is detected and skipped.
 */

export type GuardSetupClient = "claude" | "codex" | "cursor";

export const GUARD_HOOK_TIMEOUT_SECONDS = 60;

export interface GuardSetupTargetResult {
  client: GuardSetupClient;
  configPath: string;
  status: "created" | "updated" | "already-installed";
}

/** Human-readable line for one guard target, shared with `safeinstall init`. */
export function describeGuardTarget(result: GuardSetupTargetResult): string {
  const label = CLIENT_FILES[result.client].label;
  switch (result.status) {
    case "created":
      return `${label}: hook registered in new file ${result.configPath}.`;
    case "updated":
      return `${label}: hook added to existing file ${result.configPath}.`;
    case "already-installed":
      return `${label}: SafeInstall guard already registered in ${result.configPath}.`;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function guardCommand(client: GuardSetupClient): string {
  return `safeinstall guard ${client}`;
}

/**
 * The guard and nothing else: `safeinstall guard <client>`, optionally by a
 * path (quoted when it holds spaces). Anything around it (`|| true`, a
 * comment, another program in front) can discard the guard's verdict.
 */
function isGuardCommand(value: unknown, client: GuardSetupClient): boolean {
  return (
    typeof value === "string" &&
    new RegExp(
      `^\\s*(?:"[^"]*[\\\\/]safeinstall(?:\\.cmd)?"|(?:[^\\s"]*[\\\\/])?safeinstall(?:\\.cmd)?)\\s+guard\\s+${client}\\s*$`
    ).test(value)
  );
}

/**
 * Below this a cold start of Node can miss the deadline, and a hook that
 * times out lets the command through.
 */
const MINIMUM_HOOK_TIMEOUT_SECONDS = 5;

function hasUsableTimeout(hook: Record<string, unknown>): boolean {
  return hook.timeout === undefined || (typeof hook.timeout === "number" && hook.timeout >= MINIMUM_HOOK_TIMEOUT_SECONDS);
}

/** Whether a PreToolUse matcher selects the Bash tool. An absent, empty or `*` matcher selects every tool. */
function matchesBashTool(matcher: unknown): boolean {
  if (matcher === undefined || matcher === "" || matcher === "*") {
    return true;
  }
  if (typeof matcher !== "string") {
    return false;
  }
  try {
    return new RegExp(`^(?:${matcher})$`).test("Bash");
  } catch {
    return false;
  }
}

/** A PreToolUse entry (Claude Code, Codex) that runs the guard on every Bash call. */
function hasWorkingPreToolUseGuard(preToolUse: unknown[], client: "claude" | "codex"): boolean {
  return preToolUse.some(
    (group) =>
      isRecord(group) &&
      matchesBashTool(group.matcher) &&
      Array.isArray(group.hooks) &&
      group.hooks.some(
        (hook) => isRecord(hook) && hook.type === "command" && isGuardCommand(hook.command, client) && hasUsableTimeout(hook)
      )
  );
}

/**
 * Merge the SafeInstall PreToolUse hook into a Claude Code settings object.
 * Returns undefined when the guard is already registered.
 */
export function mergeClaudeSettings(existing: Record<string, unknown>): Record<string, unknown> | undefined {
  if (existing.disableAllHooks === true) {
    // An added hook would not run either, so there is nothing to report as done.
    throw new Error(
      "Cannot register the SafeInstall guard: these Claude Code settings set disableAllHooks, which switches every hook off. Remove that setting, then re-run safeinstall guard install."
    );
  }
  const settings = { ...existing };
  const hooks = isRecord(settings.hooks) ? { ...settings.hooks } : {};
  const preToolUse = Array.isArray(hooks.PreToolUse) ? [...hooks.PreToolUse] : [];

  if (hasWorkingPreToolUseGuard(preToolUse, "claude")) {
    return undefined;
  }

  preToolUse.push({
    matcher: "Bash",
    hooks: [
      {
        type: "command",
        command: guardCommand("claude"),
        timeout: GUARD_HOOK_TIMEOUT_SECONDS
      }
    ]
  });

  hooks.PreToolUse = preToolUse;
  settings.hooks = hooks;
  return settings;
}

/**
 * Merge the SafeInstall PreToolUse hook into a Codex hooks.json object.
 * Returns undefined when the guard is already registered.
 */
export function mergeCodexHooks(existing: Record<string, unknown>): Record<string, unknown> | undefined {
  const config = { ...existing };
  const hooks = isRecord(config.hooks) ? { ...config.hooks } : {};
  const preToolUse = Array.isArray(hooks.PreToolUse) ? [...hooks.PreToolUse] : [];

  if (hasWorkingPreToolUseGuard(preToolUse, "codex")) {
    return undefined;
  }

  preToolUse.push({
    matcher: "Bash",
    hooks: [
      {
        type: "command",
        command: guardCommand("codex"),
        timeout: GUARD_HOOK_TIMEOUT_SECONDS,
        statusMessage: "Checking package safety"
      }
    ]
  });

  hooks.PreToolUse = preToolUse;
  config.hooks = hooks;
  return config;
}

/**
 * Merge the SafeInstall beforeShellExecution hook into a Cursor hooks.json
 * object. Returns undefined when the guard is already registered.
 */
export function mergeCursorHooks(existing: Record<string, unknown>): Record<string, unknown> | undefined {
  const config = { ...existing };
  const hooks = isRecord(config.hooks) ? { ...config.hooks } : {};
  const beforeShellExecution = Array.isArray(hooks.beforeShellExecution)
    ? [...hooks.beforeShellExecution]
    : [];

  // Without failClosed, Cursor runs the command when the guard crashes or times out.
  if (
    beforeShellExecution.some(
      (hook) => isRecord(hook) && isGuardCommand(hook.command, "cursor") && hook.failClosed === true && hasUsableTimeout(hook)
    )
  ) {
    return undefined;
  }

  beforeShellExecution.push({
    command: guardCommand("cursor"),
    timeout: GUARD_HOOK_TIMEOUT_SECONDS,
    // The guard is a security gate: if it crashes or times out, the shell
    // command must not silently proceed.
    failClosed: true
  });

  hooks.beforeShellExecution = beforeShellExecution;
  config.hooks = hooks;
  if (config.version === undefined) {
    config.version = 1;
  }
  return config;
}

const CLIENT_FILES: Record<GuardSetupClient, { relativePath: string; label: string }> = {
  claude: { relativePath: path.join(".claude", "settings.json"), label: "Claude Code" },
  codex: { relativePath: path.join(".codex", "hooks.json"), label: "Codex" },
  cursor: { relativePath: path.join(".cursor", "hooks.json"), label: "Cursor" }
};

async function setupClient(cwd: string, client: GuardSetupClient): Promise<GuardSetupTargetResult> {
  const configPath = path.join(cwd, CLIENT_FILES[client].relativePath);
  const exists = await fileExists(configPath);

  let existing: Record<string, unknown> = {};
  if (exists) {
    const raw = await readFile(configPath, "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(
        `Cannot update ${configPath}: the file is not valid JSON (${error instanceof Error ? error.message : String(error)}). Fix it manually, then re-run safeinstall guard install.`,
        { cause: error }
      );
    }
    if (!isRecord(parsed)) {
      throw new Error(`Cannot update ${configPath}: expected a JSON object at the top level.`);
    }
    existing = parsed;
  }

  const merged =
    client === "claude"
      ? mergeClaudeSettings(existing)
      : client === "codex"
        ? mergeCodexHooks(existing)
        : mergeCursorHooks(existing);
  if (!merged) {
    return { client, configPath, status: "already-installed" };
  }

  await mkdir(path.dirname(configPath), { recursive: true });
  await writeFile(configPath, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
  return { client, configPath, status: exists ? "updated" : "created" };
}

export interface GuardSetupOptions {
  clients: GuardSetupClient[];
}

export function parseGuardSetupClients(argv: string[]): GuardSetupClient[] | Error {
  const requested: GuardSetupClient[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) {
      continue;
    }
    let value: string | undefined;

    if (token === "--client") {
      value = argv[index + 1];
      index += 1;
    } else if (token.startsWith("--client=")) {
      value = token.slice("--client=".length);
    } else {
      continue;
    }

    for (const entry of (value ?? "").split(",").map((part) => part.trim()).filter(Boolean)) {
      if (entry !== "claude" && entry !== "codex" && entry !== "cursor") {
        return new Error(`Unsupported --client value "${entry}". Supported: claude, codex, cursor.`);
      }
      if (!requested.includes(entry)) {
        requested.push(entry);
      }
    }

    if (!value) {
      return new Error("--client requires a value (claude, codex, cursor, or a comma-separated list).");
    }
  }

  return requested.length > 0 ? requested : ["claude", "codex", "cursor"];
}

export async function runGuardSetupFlow(
  cwd: string,
  argv: string[],
  options: GuardSetupOptions
): Promise<CliResult> {
  const commandString = formatCommand("safeinstall", argv);
  const existingTrustContext = await findTrustContext(cwd);
  const results: GuardSetupTargetResult[] = [];
  const failures: CliReason[] = [];

  for (const client of options.clients) {
    try {
      results.push(await setupClient(cwd, client));
    } catch (error) {
      failures.push({
        code: "guard-setup-failed",
        message: error instanceof Error ? error.message : String(error)
      });
    }
  }

  const infos = results.map(describeGuardTarget);

  if (failures.length > 0) {
    return {
      mode: "guard",
      decision: "error",
      exitCode: 1,
      exitCodeMeaning: "SafeInstall could not register all guard hooks.",
      command: argv,
      commandString,
      reasons: failures,
      summary: "Guard setup failed.",
      warnings: [],
      infos,
      affectedPackages: [],
      details: { results: results.map(({ client, configPath, status }) => ({ client, configPath, status })) }
    };
  }

  const guardChanged = results.some((result) => result.status !== "already-installed");
  const trustNextStep = !existingTrustContext
    ? "Next: run `safeinstall trust lock` to baseline the Agent Trust Surface, so hook and policy tampering is detected."
    : !existingTrustContext.hasLock
      ? "The project has a recorded Trust Surface but its lock is missing. Run `safeinstall trust status` and restore the lock before continuing."
      : guardChanged
        ? "The guard changed an existing Trust Surface. Review all drift with `safeinstall trust status`; if every change is intentional, approve the new baseline with `safeinstall trust approve`."
        : "The guard was already registered. Run `safeinstall trust status` to verify the existing baseline; no re-baseline is needed unless drift is reported.";

  return {
    mode: "guard",
    decision: "allow",
    exitCode: 0,
    exitCodeMeaning: "Guard hooks are registered.",
    command: argv,
    commandString,
    reasons: [],
    summary: "Guard hooks registered. Agent shell commands that install packages will be routed through SafeInstall.",
    warnings: [
      "The guard requires the safeinstall binary on the agent's PATH (npm install -g safeinstall-cli).",
      ...(options.clients.includes("codex")
        ? ["Codex skips new or changed project hooks until the user reviews and trusts them with `/hooks`."]
        : [])
    ],
    infos: [
      ...infos,
      trustNextStep
    ],
    affectedPackages: [],
    details: { results: results.map(({ client, configPath, status }) => ({ client, configPath, status })) }
  };
}
