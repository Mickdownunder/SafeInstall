import { lastCommitTouching } from "./git-blob";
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
 * names the exact `git diff` against it. Without such a commit it says so and
 * asks for the files to be read in full instead of implying a diff exists.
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
  const approvedCommit = baselineInDoubt ? undefined : await lastCommitTouching(root, TRUST_LOCK_RELATIVE_PATH);
  if (baselineInDoubt) {
    lines.push("The trust lock or its history is in doubt, so no commit is a safe diff base; read each changed file in full:");
    lines.push(...ordered.map((file) => `  ${file.path}`));
    return lines;
  }
  if (!approvedCommit) {
    lines.push("No committed approval to diff against; read each changed file in full:");
    lines.push(...ordered.map((file) => `  ${file.path}`));
    return lines;
  }

  const changed = ordered.filter((file) => file.change !== "added");
  const added = ordered.filter((file) => file.change === "added");
  if (changed.length > 0) {
    lines.push(
      `Changes since the last approved commit (${approvedCommit.slice(0, 12)}):`,
      `  git diff ${approvedCommit.slice(0, 12)} -- ${changed.map((file) => shellWord(file.path)).join(" ")}`
    );
  }
  if (added.length > 0) {
    lines.push("New since the last approval, read in full:");
    lines.push(...added.map((file) => `  ${file.path}`));
  }
  return lines;
}
