import { realpath } from "node:fs/promises";
import path from "node:path";
import { bindFileAsStaged, blobOidAtRef, lastCommitTouching, resolveGitRepo, toRepoRelative } from "./git-blob";
import { TRUST_LOCK_RELATIVE_PATH } from "./trust-surface";
import type { TrustFinding, TrustFindingKind, TrustSurfaceFileDrift, TrustSurfaceKind } from "./trust-surface";

/**
 * What `trust approve` shows a reviewer before asking for "yes" (issue #56):
 * the same terse prompt for a one-line rules edit and for a rewrite of the
 * enforcement files is a weak signal, and a human who cannot see the change
 * approves blind.
 *
 * The lock stores hashes, not content, so SafeInstall cannot show the change
 * itself. An approval is committed together with the lock, so the commit that
 * last changed the committed lock holds the approved state, and the review
 * names the exact `git diff` against it. That commit is a diff base only while
 * the lock on disk is the one it holds: an approval that was never committed
 * moved the baseline past every commit. Without a matching commit the review
 * says so and asks for the files to be read in full instead of implying a
 * diff exists.
 */

const FINDING_ORDER: Partial<Record<TrustFindingKind, number>> = {
  "enforcement-drift": 0,
  "tool-drift": 1,
  "unpinned-mcp": 1,
  "instruction-drift": 2,
  "hidden-unicode": 3
};

const ZONE_ORDER: Record<TrustSurfaceKind, number> = { enforcement: 0, tool: 1, instruction: 2 };

/** Findings with enforcement first, then tool, instruction and the rest, stable within each group. */
export function orderFindingsForReview(findings: TrustFinding[]): TrustFinding[] {
  const rank = (finding: TrustFinding): number => FINDING_ORDER[finding.kind] ?? 4;
  return findings
    .map((finding, index) => ({ finding, index }))
    .sort((a, b) => rank(a.finding) - rank(b.finding) || a.index - b.index)
    .map(({ finding }) => finding);
}

/** A path as one shell word: plain paths unchanged, anything else single-quoted. */
function shellWord(value: string): string {
  return /^[A-Za-z0-9._/@+-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Findings that put the committed lock itself in doubt. The commit that last
 * changed the lock may then be the tampering, and a diff against it would
 * hide the change instead of showing it.
 */
const BASELINE_DOUBT: ReadonlySet<TrustFindingKind> = new Set([
  "lock-forged",
  "lock-removed",
  "ledger-broken",
  "ledger-mismatch",
  "mirror-mismatch"
]);

export async function approvalReviewLines(
  root: string,
  files: TrustSurfaceFileDrift[],
  findings: TrustFinding[] = []
): Promise<string[]> {
  if (files.length === 0) {
    return [];
  }
  const ordered = [...files].sort((a, b) => ZONE_ORDER[a.kind] - ZONE_ORDER[b.kind] || a.path.localeCompare(b.path));
  const lines: string[] = [""];
  if (ordered.some((file) => file.kind === "enforcement")) {
    lines.push(
      "Enforcement files changed. They decide what SafeInstall blocks and whether the guard and the CI check run;",
      "approving makes this state the rule for every agent session and for CI.",
      ""
    );
  }

  const baselineInDoubt = findings.some((finding) => BASELINE_DOUBT.has(finding.kind));
  if (baselineInDoubt) {
    return [
      ...lines,
      ...readInFull("The trust lock or its history is in doubt, so no commit is a safe diff base; read each changed file in full:", ordered)
    ];
  }
  const base = await approvedDiffBase(root);
  if (base.kind === "none") {
    return [...lines, ...readInFull("No committed approval to diff against; read each changed file in full:", ordered)];
  }
  if (base.kind === "uncommitted") {
    return [
      ...lines,
      ...readInFull(
        "The current approval was never committed, so no commit holds the state these changes are measured against; read each changed file in full:",
        ordered
      )
    ];
  }

  const short = base.commit.slice(0, 12);
  const changed = ordered.filter((file) => file.change !== "added");
  const added = ordered.filter((file) => file.change === "added");
  if (changed.length > 0) {
    lines.push(
      `Changes since the last approved commit (${short}):`,
      `  git -C ${shellWord(root)} diff ${short} -- ${changed.map((file) => shellWord(file.path)).join(" ")}`
    );
  }
  if (added.length > 0) {
    lines.push("New since the last approval, read in full:");
    lines.push(...added.map((file) => `  ${file.path}`));
  }
  return lines;
}

function readInFull(heading: string, files: TrustSurfaceFileDrift[]): string[] {
  return [heading, ...files.map((file) => `  ${file.path}`)];
}

type DiffBase = { kind: "none" } | { kind: "uncommitted" } | { kind: "commit"; commit: string };

/**
 * The commit that holds the approved state the drift is measured against.
 * Drift is computed from the lock on disk, so the commit that last changed the
 * lock is that state only when its lock blob is the one on disk; otherwise the
 * baseline was approved after that commit and diffing against it would show
 * the wrong change, or none.
 */
async function approvedDiffBase(root: string): Promise<DiffBase> {
  const repo = await resolveGitRepo(root);
  if (!repo) {
    return { kind: "none" };
  }
  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(root);
  } catch {
    return { kind: "none" };
  }
  const lockPath = toRepoRelative(repo.root, path.join(canonicalRoot, TRUST_LOCK_RELATIVE_PATH));
  const commit = await lastCommitTouching(repo.root, lockPath);
  if (!commit) {
    return { kind: "none" };
  }
  const [committed, onDisk] = await Promise.all([
    blobOidAtRef(repo, commit, lockPath),
    bindFileAsStaged(repo, lockPath).catch(() => undefined)
  ]);
  if (committed === undefined || onDisk === undefined || committed !== onDisk.blobOid) {
    return { kind: "uncommitted" };
  }
  return { kind: "commit", commit };
}
