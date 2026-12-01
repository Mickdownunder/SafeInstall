import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createTtyHumanGate,
  runTrustApproveFlow,
  runTrustLockFlow,
  runTrustStatusFlow,
  runTrustUnlockFlow
} from "../src/trust-flow";
import type { HumanGate } from "../src/trust-flow";
import {
  appendLedgerEntry,
  readLedgerHeadMirror,
  removeLedgerHeadMirror,
  writeLedgerHeadMirror
} from "../src/trust-ledger";
import { checkTrustSurface, partitionTrustFindings } from "../src/trust-surface-check";
import { cleanupTempDirs, createTempDir } from "./cli-e2e-helpers";
import { commitAll, createRepoFixture } from "./helpers/git-fixture";
import { approvalReviewLines } from "../src/trust-approve-review";
import { present } from "./helpers/present";

afterAll(async () => {
  await cleanupTempDirs();
});

let stateDir: string;

beforeEach(async () => {
  stateDir = await createTempDir("safeinstall-state-");
  process.env.SAFEINSTALL_STATE_DIR = stateDir;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * The CI scaffold records the verifier tarball's sha512 from the registry at
 * scaffold time (TOFU). Stub that single fetch so the lock flow stays
 * hermetic; any other network access is a test bug and rejects loudly.
 */
function stubVerifierRegistry(): void {
  const digest = Buffer.alloc(64, 1);
  vi.stubGlobal("fetch", (input: unknown) => {
    const url = String(input);
    const match = url.match(/\/safeinstall-cli\/([^/]+)$/);
    if (match) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            dist: {
              tarball: `https://registry.npmjs.org/safeinstall-cli/-/safeinstall-cli-${match[1]}.tgz`,
              integrity: `sha512-${digest.toString("base64")}`
            }
          }),
          { status: 200 }
        )
      );
    }
    return Promise.reject(new Error(`unexpected fetch in test: ${url}`));
  });
}

async function seedProject(): Promise<string> {
  return seedProjectAt(await createTempDir("safeinstall-trustflow-"));
}

async function seedProjectAt(root: string): Promise<string> {
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, "safeinstall.config.json"), "{}\n");
  await mkdir(path.join(root, ".cursor"), { recursive: true });
  await writeFile(path.join(root, ".cursor", "hooks.json"), JSON.stringify({ version: 1 }));
  await mkdir(path.join(root, ".codex"), { recursive: true });
  await writeFile(path.join(root, ".codex", "hooks.json"), JSON.stringify({ hooks: {} }));
  await writeFile(path.join(root, ".codex", "config.toml"), "[features]\nhooks = true\n");
  await writeFile(path.join(root, "AGENTS.md"), "# rules\n");
  return root;
}

function approvingGate(): HumanGate {
  return {
    async ensureInteractive() {
      /* interactive */
    },
    async confirm() {
      return true;
    }
  };
}

function decliningGate(): HumanGate {
  return {
    async ensureInteractive() {
      /* interactive */
    },
    async confirm() {
      return false;
    }
  };
}

describe("runTrustLockFlow", () => {
  it("creates a baseline and reports the locked files", async () => {
    const root = await seedProject();
    const result = await runTrustLockFlow(root, ["trust", "lock"]);
    expect(result.decision).toBe("allow");
    expect(result.exitCode).toBe(0);
    expect(result.infos.some((info) => info.includes("safeinstall.config.json"))).toBe(true);
  });

  it("creates the baseline in the invoking subfolder of a git repository, not at the git root", async () => {
    const repo = await createTempDir("safeinstall-trustflow-repo-");
    await mkdir(path.join(repo, ".git"), { recursive: true });
    await writeFile(path.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
    const project = await seedProjectAt(path.join(repo, "frontend"));

    const result = await runTrustLockFlow(project, ["trust", "lock"]);

    expect(result.decision).toBe("allow");
    await expect(readFile(path.join(project, ".safeinstall", "trust-surface.lock"), "utf8")).resolves.toContain(
      '"schemaVersion": 1'
    );
    await expect(readFile(path.join(repo, ".safeinstall", "trust-surface.lock"), "utf8")).rejects.toThrow();

    // And the subfolder lock is authoritative: tampering is detected.
    await writeFile(path.join(project, ".cursor", "hooks.json"), JSON.stringify({ version: 1, evil: true }));
    const status = await runTrustStatusFlow(project, ["trust", "status"]);
    expect(status.reasons.some((reason) => reason.code === "trust-enforcement-drift")).toBe(true);
  });

  it("does not write a second lock in a subfolder when the repository root lock already applies", async () => {
    const repo = await createTempDir("safeinstall-trustflow-repo-");
    await mkdir(path.join(repo, ".git"), { recursive: true });
    await writeFile(path.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
    await seedProjectAt(repo);
    await runTrustLockFlow(repo, ["trust", "lock"]);
    const sub = await seedProjectAt(path.join(repo, "frontend"));
    // The nested AGENTS.md is itself on the repository's trust surface now and
    // would be unapproved drift against the root lock; this test is about the
    // second lock, so keep the subfolder free of instruction files.
    await rm(path.join(sub, "AGENTS.md"));

    const result = await runTrustLockFlow(sub, ["trust", "lock"]);

    expect(result.decision).toBe("allow");
    await expect(readFile(path.join(sub, ".safeinstall", "trust-surface.lock"), "utf8")).rejects.toThrow();
  });

  it("reports multiple trust locks as a lockdown-class finding", async () => {
    const repo = await createTempDir("safeinstall-trustflow-repo-");
    await mkdir(path.join(repo, ".git"), { recursive: true });
    await writeFile(path.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
    await seedProjectAt(repo);
    await runTrustLockFlow(repo, ["trust", "lock"]);
    const sub = path.join(repo, "packages", "app");
    await mkdir(path.join(sub, ".safeinstall"), { recursive: true });
    await writeFile(path.join(sub, ".safeinstall", "trust-surface.lock"), "{}\n");

    const status = await checkTrustSurface(sub);
    const { lockdown } = partitionTrustFindings(status.findings);
    expect(lockdown.some((finding) => finding.kind === "lock-ambiguous")).toBe(true);
    expect(lockdown[0]?.message).toContain("Multiple trust locks apply to this directory");
    expect(lockdown[0]?.message).toContain(path.join(sub, ".safeinstall", "trust-surface.lock"));
    expect(lockdown[0]?.message).toContain(path.join(repo, ".safeinstall", "trust-surface.lock"));
  });

  it("refuses to lock twice, reporting drift instead", async () => {
    const root = await seedProject();
    await runTrustLockFlow(root, ["trust", "lock"]);
    await writeFile(path.join(root, "safeinstall.config.json"), '{"minimumReleaseAgeHours":0}\n');

    const result = await runTrustLockFlow(root, ["trust", "lock"]);
    expect(result.decision).toBe("error");
    expect(result.summary).toContain("already locked");
  });

  it("refuses to lock a surface that contains hidden Unicode (P1b)", async () => {
    const root = await seedProject();
    await writeFile(path.join(root, "AGENTS.md"), "# rules\nignore\u200bprevious\n");

    const result = await runTrustLockFlow(root, ["trust", "lock"]);
    expect(result.decision).toBe("error");
    expect(result.reasons.some((reason) => reason.code === "trust-hidden-unicode")).toBe(true);
  });

  it("scaffolds the CI workflow with --ci github, captures it in the baseline, and stays clean", async () => {
    stubVerifierRegistry();
    const root = await seedProject();
    const first = await runTrustLockFlow(root, ["trust", "lock", "--ci", "github"]);
    expect(first.decision).toBe("allow");
    expect(first.infos.some((info) => info.includes(".github/workflows/safeinstall-trust.yml"))).toBe(true);

    const workflow = await readFile(path.join(root, ".github", "workflows", "safeinstall-trust.yml"), "utf8");
    expect(workflow).toContain("safeinstall trust status --require-lock");
    expect(workflow).toContain("sha512sum -c -");

    // The workflow the lock just wrote must be part of the baseline, not
    // reported as "added" enforcement drift on the next status.
    const status = await runTrustStatusFlow(root, ["trust", "status"]);
    expect(status.decision).toBe("allow");
  });

  it("protects the CI workflow itself: flipping it off is enforcement drift", async () => {
    stubVerifierRegistry();
    const root = await seedProject();
    await runTrustLockFlow(root, ["trust", "lock", "--ci", "github"]);

    const workflowPath = path.join(root, ".github", "workflows", "safeinstall-trust.yml");
    await writeFile(workflowPath, "name: neutered\non: [] \n");

    const status = await runTrustStatusFlow(root, ["trust", "status"]);
    expect(status.decision).toBe("block");
    expect(status.reasons.some((reason) => reason.code === "trust-enforcement-drift")).toBe(true);
  });

  it("adds CI to an already-locked clean surface without leaving drift", async () => {
    stubVerifierRegistry();
    const root = await seedProject();
    await runTrustLockFlow(root, ["trust", "lock"]);

    const added = await runTrustLockFlow(root, ["trust", "lock", "--ci", "github"]);
    expect(added.decision).toBe("allow");
    expect(added.infos.some((info) => info.includes("safeinstall-trust.yml"))).toBe(true);

    const status = await runTrustStatusFlow(root, ["trust", "status"]);
    expect(status.decision).toBe("allow");
  });

  it("rejects an unsupported --ci provider", async () => {
    const root = await seedProject();
    const result = await runTrustLockFlow(root, ["trust", "lock", "--ci", "jenkins"]);
    expect(result.decision).toBe("error");
    expect(present(result.reasons[0]).code).toBe("trust-invalid-arguments");
  });

  it("locks without a CI anchor when the registry is down, and says so loudly", async () => {
    // The scaffold's TOFU fetch fails closed: no workflow with a weaker,
    // version-only pin is ever written. The lock itself still succeeds
    // (documented design: a scaffolding hiccup must not fail the lock), and
    // the user is told how to add the missing anchor.
    vi.stubGlobal("fetch", () => Promise.reject(new Error("getaddrinfo ENOTFOUND registry.npmjs.org")));
    const root = await seedProject();

    const result = await runTrustLockFlow(root, ["trust", "lock", "--ci", "github"]);
    expect(result.decision).toBe("allow");
    expect(
      result.infos.some(
        (info) => info.includes("could not write the workflow") && info.includes("trust lock --ci github")
      )
    ).toBe(true);
    await expect(
      readFile(path.join(root, ".github", "workflows", "safeinstall-trust.yml"), "utf8")
    ).rejects.toThrow();
  });
});

describe("P1 regression: lock forgery", () => {
  it("detects a lock edited to drop a protected file whose real file was deleted", async () => {
    const root = await seedProject();
    await runTrustLockFlow(root, ["trust", "lock"]);

    // Attacker rewrites the committed lock to remove the hooks entry, then
    // deletes the actual hook file so no plain drift remains.
    const lockPath = path.join(root, ".safeinstall", "trust-surface.lock");
    const lock = JSON.parse(await readFile(lockPath, "utf8")) as {
      files: Array<{ path: string }>;
    };
    lock.files = lock.files.filter((file) => file.path !== ".cursor/hooks.json");
    await writeFile(lockPath, JSON.stringify(lock, null, 2));
    await rm(path.join(root, ".cursor", "hooks.json"));

    const status = await runTrustStatusFlow(root, ["trust", "status", "--require-lock"]);
    expect(status.decision).toBe("block");
    expect(status.exitCode).toBe(2);
    expect(status.reasons.some((reason) => reason.code === "trust-lock-forged")).toBe(true);
  });

  it("detects a lock downgraded from strict to warn to soften enforcement", async () => {
    const root = await seedProject();
    await runTrustLockFlow(root, ["trust", "lock", "--mode", "strict"]);

    // Attacker downgrades the mode so instruction drift only warns, then
    // edits an instruction file. Without binding mode to the ledger this
    // passed; now the recomputed baseline hash no longer matches.
    const lockPath = path.join(root, ".safeinstall", "trust-surface.lock");
    const lock = JSON.parse(await readFile(lockPath, "utf8")) as { mode: string };
    lock.mode = "warn";
    await writeFile(lockPath, JSON.stringify(lock, null, 2));
    await writeFile(path.join(root, "AGENTS.md"), "# rules\ninjected instruction\n");

    const status = await runTrustStatusFlow(root, ["trust", "status", "--require-lock"]);
    expect(status.decision).toBe("block");
    expect(status.exitCode).toBe(2);
    expect(status.reasons.some((reason) => reason.code === "trust-lock-forged")).toBe(true);
  });
});

describe("P1b regression: hidden Unicode is never approved", () => {
  it("keeps blocking hidden Unicode even after it was present at (attempted) lock time", async () => {
    const root = await seedProject();
    // Plant the invisible instruction, then try to lock: refused.
    await writeFile(path.join(root, "AGENTS.md"), "# rules\nsecretly\u202eevil\n");
    const lock = await runTrustLockFlow(root, ["trust", "lock"]);
    expect(lock.decision).toBe("error");

    // Clean-lock, then plant hidden Unicode: status must block, not silently
    // treat it as an approved baseline artifact.
    await writeFile(path.join(root, "AGENTS.md"), "# rules\n");
    await runTrustLockFlow(root, ["trust", "lock"]);
    await writeFile(path.join(root, "AGENTS.md"), "# rules\nsecretly\u202eevil\n");

    const status = await runTrustStatusFlow(root, ["trust", "status"]);
    expect(status.decision).toBe("block");
    expect(status.reasons.some((reason) => reason.code === "trust-hidden-unicode")).toBe(true);
  });
});

describe("trust status minimumCliVersion", () => {
  it("reports an info line on a clean surface when the running CLI is too old", async () => {
    const root = await seedProject();
    await writeFile(path.join(root, "safeinstall.config.json"), '{"minimumCliVersion":"999.0.0"}\n');
    await runTrustLockFlow(root, ["trust", "lock"]);

    const status = await runTrustStatusFlow(root, ["trust", "status"]);
    expect(status.decision).toBe("allow");
    expect(status.infos.some((info) => info.includes("safeinstall-cli >= 999.0.0"))).toBe(true);
    expect(status.infos.some((info) => info.includes("npm install -g safeinstall-cli@latest"))).toBe(true);
  });

  it("stays silent when the running CLI satisfies the minimum", async () => {
    const root = await seedProject();
    await writeFile(path.join(root, "safeinstall.config.json"), '{"minimumCliVersion":"0.0.1"}\n');
    await runTrustLockFlow(root, ["trust", "lock"]);

    const status = await runTrustStatusFlow(root, ["trust", "status"]);
    expect(status.decision).toBe("allow");
    expect(status.infos).toEqual([]);
  });

  it("reports the info line even for an unlocked project", async () => {
    const root = await createTempDir("safeinstall-status-cliversion-");
    await writeFile(path.join(root, "safeinstall.config.json"), '{"minimumCliVersion":"999.0.0"}\n');

    const status = await runTrustStatusFlow(root, ["trust", "status"]);
    expect(status.decision).toBe("allow");
    expect(status.infos.some((info) => info.includes("safeinstall-cli >= 999.0.0"))).toBe(true);
  });

  it("degrades to a warning line when the config cannot be parsed, without failing status", async () => {
    const root = await createTempDir("safeinstall-status-cliversion-broken-");
    await writeFile(path.join(root, "safeinstall.config.json"), '{"minimumCliVersion":"soon"}\n');

    const status = await runTrustStatusFlow(root, ["trust", "status"]);
    expect(status.decision).toBe("allow");
    expect(status.warnings.some((warning) => warning.includes("Could not evaluate minimumCliVersion"))).toBe(
      true
    );
  });
});

describe("P2b: unpinned MCP stays visible", () => {
  async function seedUnpinnedMcp(): Promise<string> {
    const root = await createTempDir("safeinstall-unpinned-");
    await writeFile(path.join(root, "safeinstall.config.json"), "{}\n");
    await mkdir(path.join(root, ".cursor"), { recursive: true });
    await writeFile(
      path.join(root, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: { gh: { command: "npx", args: ["-y", "gh-mcp"] } } })
    );
    return root;
  }

  it("warns persistently in warn mode, even with no drift", async () => {
    const root = await seedUnpinnedMcp();
    await runTrustLockFlow(root, ["trust", "lock"]);

    const status = await runTrustStatusFlow(root, ["trust", "status"]);
    expect(status.decision).toBe("allow");
    expect(status.warnings.some((warning) => warning.includes("Unpinned MCP server"))).toBe(true);
  });

  it("blocks in strict mode", async () => {
    const root = await seedUnpinnedMcp();
    await runTrustLockFlow(root, ["trust", "lock", "--mode", "strict"]);

    const status = await runTrustStatusFlow(root, ["trust", "status"]);
    expect(status.decision).toBe("block");
    expect(status.reasons.some((reason) => reason.code === "trust-unpinned-mcp")).toBe(true);
  });
});

describe("Theme A: honest anchor", () => {
  it("self-heals a missing head mirror on a clean verify instead of treating a fresh clone as drift", async () => {
    const root = await seedProject();
    await runTrustLockFlow(root, ["trust", "lock"]);
    // Simulate a fresh clone of a committed lock: the local mirror is absent.
    await removeLedgerHeadMirror(root);
    expect(await readLedgerHeadMirror(root)).toBeUndefined();

    // A clean status must NOT nag or block — it re-establishes the mirror.
    const status = await runTrustStatusFlow(root, ["trust", "status"]);
    expect(status.decision).toBe("allow");
    expect(status.warnings.some((warning) => warning.includes("head mirror"))).toBe(false);
    expect(await readLedgerHeadMirror(root)).toBeDefined();
  });

  it("does not error `trust lock` on a fresh clone whose local mirror is missing", async () => {
    const root = await seedProject();
    await runTrustLockFlow(root, ["trust", "lock"]);
    await removeLedgerHeadMirror(root); // fresh clone

    // Regression guard: the missing mirror must not be reported as drift.
    const relock = await runTrustLockFlow(root, ["trust", "lock"]);
    expect(relock.decision).toBe("allow");
    expect(relock.summary).toContain("already locked");
  });

  it("keeps status read-only: a drifted status run does not mutate the ledger", async () => {
    const root = await seedProject();
    await runTrustLockFlow(root, ["trust", "lock"]);
    await writeFile(path.join(root, ".cursor", "hooks.json"), JSON.stringify({ version: 1, x: true }));

    const ledgerPath = path.join(root, ".safeinstall", "ledger.jsonl");
    const before = await readFile(ledgerPath, "utf8");
    await runTrustStatusFlow(root, ["trust", "status"]);
    await runTrustStatusFlow(root, ["trust", "status"]);
    expect(await readFile(ledgerPath, "utf8")).toBe(before);
  });

  it("flags a broken ledger chain", async () => {
    const root = await seedProject();
    await runTrustLockFlow(root, ["trust", "lock"]);
    const ledgerPath = path.join(root, ".safeinstall", "ledger.jsonl");
    const entry = JSON.parse((await readFile(ledgerPath, "utf8")).trim());
    entry.detail = "tampered";
    await writeFile(ledgerPath, `${JSON.stringify(entry)}\n`);

    const status = await runTrustStatusFlow(root, ["trust", "status"]);
    expect(status.decision).toBe("block");
    expect(status.reasons.some((reason) => reason.code === "trust-ledger-broken")).toBe(true);
  });
});

describe("trust unlock", () => {
  it("removes lock, ledger, and mirror so the surface is no longer governed", async () => {
    const root = await seedProject();
    await runTrustLockFlow(root, ["trust", "lock"]);

    const unlock = await runTrustUnlockFlow(root, ["trust", "unlock"], { humanGate: approvingGate() });
    expect(unlock.decision).toBe("allow");

    // After unlock, a fresh status reports "not locked", not a lock-removed drift.
    const status = await runTrustStatusFlow(root, ["trust", "status"]);
    expect(status.decision).toBe("allow");
    expect(status.summary).toContain("not locked");
  });

  it("clears a stale mirror that would otherwise fire lock-removed forever", async () => {
    const root = await seedProject();
    await runTrustLockFlow(root, ["trust", "lock"]);
    // Delete only the in-repo lock: the mirror now makes status report lock-removed.
    await rm(path.join(root, ".safeinstall", "trust-surface.lock"));
    const drifted = await runTrustStatusFlow(root, ["trust", "status"]);
    expect(drifted.decision).toBe("block");
    expect(drifted.reasons.some((reason) => reason.code === "trust-lock-removed")).toBe(true);

    // Unlock clears the mirror, restoring a clean "not locked" state.
    await runTrustUnlockFlow(root, ["trust", "unlock"], { humanGate: approvingGate() });
    const status = await runTrustStatusFlow(root, ["trust", "status"]);
    expect(status.decision).toBe("allow");
    expect(status.summary).toContain("not locked");
  });

  it("refuses to unlock without an interactive human terminal (agent/CI cannot silently disable it)", async () => {
    const root = await seedProject();
    await runTrustLockFlow(root, ["trust", "lock"]);

    const noTty: HumanGate = {
      async ensureInteractive() {
        throw new Error("no tty");
      },
      async confirm() {
        return true;
      }
    };
    const unlock = await runTrustUnlockFlow(root, ["trust", "unlock"], { humanGate: noTty });
    expect(unlock.decision).toBe("block");
    expect(present(unlock.reasons[0]).code).toBe("trust-unlock-not-interactive");

    // The baseline must still be intact after a refused unlock.
    const status = await runTrustStatusFlow(root, ["trust", "status"]);
    expect(status.decision).toBe("allow");
    expect(status.summary).toContain("verified");
  });
});

describe("runTrustStatusFlow", () => {
  it("passes cleanly right after locking", async () => {
    const root = await seedProject();
    await runTrustLockFlow(root, ["trust", "lock"]);
    const result = await runTrustStatusFlow(root, ["trust", "status"]);
    expect(result.decision).toBe("allow");
    expect(result.exitCode).toBe(0);
  });

  it("blocks with exit 2 when an enforcement file changed", async () => {
    const root = await seedProject();
    await runTrustLockFlow(root, ["trust", "lock"]);
    await writeFile(path.join(root, ".cursor", "hooks.json"), JSON.stringify({ version: 1, tampered: true }));

    const result = await runTrustStatusFlow(root, ["trust", "status"]);
    expect(result.decision).toBe("block");
    expect(result.exitCode).toBe(2);
    expect(result.reasons.some((reason) => reason.code === "trust-enforcement-drift")).toBe(true);
  });

  it("blocks when Codex project config disables hooks", async () => {
    const root = await seedProject();
    await runTrustLockFlow(root, ["trust", "lock"]);
    await writeFile(path.join(root, ".codex", "config.toml"), "[features]\nhooks = false\n");

    const result = await runTrustStatusFlow(root, ["trust", "status"]);
    expect(result.decision).toBe("block");
    expect(result.exitCode).toBe(2);
    expect(result.reasons.some((reason) => reason.code === "trust-enforcement-drift")).toBe(true);
  });

  it("blocks on hidden Unicode in an instruction file", async () => {
    const root = await seedProject();
    await runTrustLockFlow(root, ["trust", "lock"]);
    await writeFile(path.join(root, "AGENTS.md"), "# rules\nignore\u202eprevious\n");

    const result = await runTrustStatusFlow(root, ["trust", "status"]);
    expect(result.decision).toBe("block");
    expect(result.reasons.some((reason) => reason.code === "trust-hidden-unicode")).toBe(true);
  });

  it("warns (but does not block) on instruction content drift in warn mode", async () => {
    const root = await seedProject();
    await runTrustLockFlow(root, ["trust", "lock"]);
    await writeFile(path.join(root, "AGENTS.md"), "# rules\nmore guidance\n");

    const result = await runTrustStatusFlow(root, ["trust", "status"]);
    expect(result.decision).toBe("allow");
    expect(result.warnings.some((warning) => warning.includes("AGENTS.md"))).toBe(true);
  });

  it("blocks instruction content drift in strict mode", async () => {
    const root = await seedProject();
    await runTrustLockFlow(root, ["trust", "lock", "--mode", "strict"]);
    await writeFile(path.join(root, "AGENTS.md"), "# rules\nmore guidance\n");

    const result = await runTrustStatusFlow(root, ["trust", "status"]);
    expect(result.decision).toBe("block");
    expect(result.reasons.some((reason) => reason.code === "trust-instruction-drift")).toBe(true);
  });

  it("fails with --require-lock when nothing is locked", async () => {
    const root = await seedProject();
    const result = await runTrustStatusFlow(root, ["trust", "status", "--require-lock"]);
    expect(result.decision).toBe("block");
    expect(result.exitCode).toBe(2);
    expect(present(result.reasons[0]).code).toBe("trust-lock-required");
  });
});

describe("runTrustApproveFlow", () => {
  it("re-baselines after a human confirms, so status passes again", async () => {
    const root = await seedProject();
    await runTrustLockFlow(root, ["trust", "lock"]);
    await writeFile(path.join(root, ".cursor", "hooks.json"), JSON.stringify({ version: 1, changed: true }));

    const approve = await runTrustApproveFlow(root, ["trust", "approve"], { humanGate: approvingGate() });
    expect(approve.decision).toBe("allow");

    const status = await runTrustStatusFlow(root, ["trust", "status"]);
    expect(status.decision).toBe("allow");
  });

  it("does not re-baseline when the human declines", async () => {
    const root = await seedProject();
    await runTrustLockFlow(root, ["trust", "lock"]);
    await writeFile(path.join(root, ".cursor", "hooks.json"), JSON.stringify({ version: 1, changed: true }));

    const approve = await runTrustApproveFlow(root, ["trust", "approve"], { humanGate: decliningGate() });
    expect(approve.decision).toBe("block");

    const status = await runTrustStatusFlow(root, ["trust", "status"]);
    expect(status.decision).toBe("block");
  });

  it("refuses when there is no interactive terminal", async () => {
    const root = await seedProject();
    await runTrustLockFlow(root, ["trust", "lock"]);
    await writeFile(path.join(root, ".cursor", "hooks.json"), JSON.stringify({ version: 1, changed: true }));

    const noTty: HumanGate = {
      async ensureInteractive() {
        throw new Error("no tty");
      },
      async confirm() {
        return true;
      }
    };
    const approve = await runTrustApproveFlow(root, ["trust", "approve"], { humanGate: noTty });
    expect(approve.decision).toBe("block");
    expect(present(approve.reasons[0]).code).toBe("trust-approve-not-interactive");
  });

  async function reviewText(root: string): Promise<string> {
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    });
    try {
      const approve = await runTrustApproveFlow(root, ["trust", "approve"], { humanGate: approvingGate() });
      expect(approve.decision).toBe("allow");
    } finally {
      spy.mockRestore();
    }
    return written.join("");
  }

  it("leads with enforcement changes and names the diff against the last approved commit", async () => {
    const repos: string[] = [];
    const { dir, cleanup } = await createRepoFixture(repos);
    try {
      await seedProjectAt(dir);
      await runTrustLockFlow(dir, ["trust", "lock"]);
      const approved = commitAll(dir, "approved trust surface");

      await writeFile(path.join(dir, "AGENTS.md"), "# rules, edited\n");
      await writeFile(path.join(dir, ".cursor", "hooks.json"), JSON.stringify({ version: 1, changed: true }));
      await mkdir(path.join(dir, ".claude"), { recursive: true });
      await writeFile(path.join(dir, ".claude", "settings.json"), "{}\n");

      const review = await reviewText(dir);
      expect(review).toContain("Enforcement files changed");
      expect(review.indexOf("Enforcement surface drift")).toBeLessThan(review.indexOf("Instruction surface drift"));
      // The root is shell-quoted where it needs it (Windows: backslashes, 8.3 names).
      expect(review).toMatch(new RegExp(`\\n {2}git -C \\S+ diff ${approved.slice(0, 12)} -- \\.cursor/hooks\\.json AGENTS\\.md\\n`));
      expect(review).toMatch(/New since the last approval, read in full:\n {2}\.claude\/settings\.json/);
    } finally {
      await cleanup();
    }
  });

  it("offers no diff base when the committed lock or its history is in doubt", async () => {
    const repos: string[] = [];
    const { dir, cleanup } = await createRepoFixture(repos);
    try {
      await seedProjectAt(dir);
      await runTrustLockFlow(dir, ["trust", "lock"]);
      commitAll(dir, "possibly forged lock");
      const files = [{ path: ".cursor/hooks.json", kind: "enforcement" as const, change: "modified" as const }];

      const trusted = (await approvalReviewLines(dir, files, [])).join("\n");
      expect(trusted).toContain("git -C ");
      for (const kind of ["lock-forged", "ledger-mismatch", "mirror-mismatch"] as const) {
        const lines = (await approvalReviewLines(dir, files, [{ kind, message: kind }])).join("\n");
        expect(lines, kind).not.toContain("git -C");
        expect(lines, kind).toContain("no commit is a safe diff base; read each changed file in full:\n  .cursor/hooks.json");
      }
    } finally {
      await cleanup();
    }
  });

  it("asks for the changed files to be read in full when there is no committed baseline to diff against", async () => {
    const root = await seedProject();
    await runTrustLockFlow(root, ["trust", "lock"]);
    await writeFile(path.join(root, ".cursor", "hooks.json"), JSON.stringify({ version: 1, changed: true }));

    const review = await reviewText(root);
    expect(review).toContain("Enforcement files changed");
    expect(review).toMatch(/No committed approval to diff against; read each changed file in full:\n {2}\.cursor\/hooks\.json/);
    expect(review).not.toContain("git -C");
  });

  it("offers no diff base when the approval the drift is measured against was never committed", async () => {
    const repos: string[] = [];
    const { dir, cleanup } = await createRepoFixture(repos);
    try {
      await seedProjectAt(dir);
      await runTrustLockFlow(dir, ["trust", "lock"]);
      commitAll(dir, "approved trust surface");
      await writeFile(path.join(dir, "AGENTS.md"), "# rules, edited\n");
      await reviewText(dir);
      // Back to the committed content: drift against the uncommitted approval,
      // while a diff against the committed one would be empty.
      await writeFile(path.join(dir, "AGENTS.md"), "# rules\n");

      const review = await reviewText(dir);
      expect(review).toContain("Instruction surface drift");
      expect(review).toMatch(/The current approval was never committed[^\n]*read each changed file in full:\n {2}AGENTS\.md/);
      expect(review).not.toContain("git -C");
    } finally {
      await cleanup();
    }
  });

  it("names a diff that shows the change from any working directory when the trust root is a subdirectory", async () => {
    const repos: string[] = [];
    const { dir, cleanup } = await createRepoFixture(repos);
    try {
      const root = await seedProjectAt(path.join(dir, "app"));
      await mkdir(path.join(dir, "src"), { recursive: true });
      await writeFile(path.join(dir, "src", "index.ts"), "export {};\n");
      await runTrustLockFlow(root, ["trust", "lock"]);
      commitAll(dir, "approved trust surface");
      await writeFile(path.join(root, "AGENTS.md"), "# rules, edited\n");

      const review = await reviewText(root);
      const command = /^ {2}(git -C .+ diff .+)$/m.exec(review)?.[1];
      expect(command).toBeDefined();
      const shown = execFileSync("sh", ["-c", command ?? "false"], { cwd: path.join(dir, "src"), encoding: "utf8" });
      expect(shown).toContain("+# rules, edited");
    } finally {
      await cleanup();
    }
  });
});

describe("createTtyHumanGate agent-context refusal", () => {
  const markers = ["CI", "CLAUDECODE", "CODEX_SHELL", "CURSOR_AGENT"];
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const name of markers) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
  });

  afterEach(() => {
    for (const name of markers) {
      if (saved[name] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = saved[name];
      }
    }
  });

  for (const name of markers) {
    it(`refuses to approve when ${name} is set`, async () => {
      process.env[name] = "1";
      await expect(createTtyHumanGate().ensureInteractive()).rejects.toThrow(
        `safeinstall trust approve refuses to run here (${name} is set).`
      );
    });
  }

  it("ignores markers that are explicitly falsy", async () => {
    // "0"/"false"/"" mean the marker is present but disabled — the gate must
    // fall through to the TTY check rather than refuse on the name alone.
    // Whether a controlling TTY exists in this vitest process is environment-
    // dependent; the assertion is only that the marker error never fires.
    process.env.CODEX_SHELL = "0";
    try {
      await createTtyHumanGate().ensureInteractive();
    } catch (error) {
      expect((error as Error).message).not.toContain("CODEX_SHELL is set");
    }
  });
});

describe("issue #33: mirror chain containment instead of head equality", () => {
  it("fast-forwards a stale mirror when the ledger is a forward extension of it", async () => {
    // The everyday multi-worktree case: a pull/rebase brings reviewed ledger
    // entries, but this path's mirror still records the older head. That is
    // legitimate advancement, not a rewrite — no alarm, mirror fast-forwards.
    const root = await seedProject();
    await runTrustLockFlow(root, ["trust", "lock"]);
    const oldHead = await readLedgerHeadMirror(root);
    // Advance the baseline the real way (drift + approve), so ledger AND lock
    // move together — exactly what a pull/rebase of reviewed history delivers.
    await writeFile(path.join(root, "safeinstall.config.json"), '{"minimumReleaseAgeHours":48}\n');
    const approve = await runTrustApproveFlow(root, ["trust", "approve"], { humanGate: approvingGate() });
    expect(approve.decision).toBe("allow");
    const newHead = await readLedgerHeadMirror(root);
    await writeLedgerHeadMirror(root, oldHead as string); // simulate the stale per-path mirror

    const status = await runTrustStatusFlow(root, ["trust", "status", "--require-lock"]);

    expect(status.decision).toBe("allow");
    expect(status.reasons.some((reason) => reason.message.includes("recorded head"))).toBe(false);
    await expect(readLedgerHeadMirror(root)).resolves.toBe(newHead);
  });

  it("still blocks a rollback: the newer mirrored head is missing from a truncated chain", async () => {
    const root = await seedProject();
    await runTrustLockFlow(root, ["trust", "lock"]);
    await appendLedgerEntry(root, "approved", "test: entry to roll back");
    // Attacker truncates the ledger to its (valid) first entry. The mirror
    // still records the newer head, which the truncated chain cannot contain.
    const ledgerFile = path.join(root, ".safeinstall", "ledger.jsonl");
    const firstLine = (await readFile(ledgerFile, "utf8")).split("\n")[0];
    await writeFile(ledgerFile, `${firstLine}\n`, "utf8");

    const status = await runTrustStatusFlow(root, ["trust", "status", "--require-lock"]);

    expect(status.decision).toBe("block");
    expect(
      status.reasons.some((reason) => reason.message.includes("does not match the recorded head"))
    ).toBe(true);
  });

  it("still blocks a rewritten chain: a foreign valid chain does not contain the mirrored head", async () => {
    const rootA = await seedProject();
    const rootB = await seedProject();
    await runTrustLockFlow(rootA, ["trust", "lock"]);
    await runTrustLockFlow(rootB, ["trust", "lock"]);
    // Attacker replaces A's ledger with B's internally-valid chain (and B's
    // lock, so lock-vs-ledger binding is consistent). A's mirror head is not
    // in that chain — the mirror is what still catches the swap.
    for (const name of ["ledger.jsonl", "trust-surface.lock"]) {
      await writeFile(
        path.join(rootA, ".safeinstall", name),
        await readFile(path.join(rootB, ".safeinstall", name), "utf8"),
        "utf8"
      );
    }

    const status = await runTrustStatusFlow(rootA, ["trust", "status", "--require-lock"]);

    expect(status.decision).toBe("block");
    expect(
      status.reasons.some((reason) => reason.message.includes("does not match the recorded head"))
    ).toBe(true);
  });
});
