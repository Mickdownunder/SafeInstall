import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { TextDecoder } from "node:util";

/**
 * Git blob bindings for decision records (RFC-001 §5.2, decision D2).
 *
 * Records bind repository files by the blob OID git itself would stage
 * (`git hash-object --path`), paired with an independent sha256 over the same
 * staged bytes. Binding as-staged makes record-time identity and commit-time
 * identity agree by construction, and makes every working-tree
 * materialization knob (core.autocrlf, smudge/clean filters, uncommitted
 * .git/info/attributes) irrelevant to what the binding means: any staged-byte
 * manipulation surfaces as a plain OID mismatch in CI.
 *
 * All git invocations are argument-array spawns (never a shell), and paths
 * are passed behind `--` where git accepts it.
 */

export type GitObjectFormat = "sha1" | "sha256";

export interface GitRepoContext {
  /** Absolute path of the repository's working-tree root. */
  root: string;
  objectFormat: GitObjectFormat;
}

/** One file bound to repository content (RFC-001 §5.2). */
export interface GitFileBinding {
  /** Repository-relative path, forward slashes. */
  path: string;
  /** Blob OID exactly as git would stage the content. */
  blobOid: string;
  objectFormat: GitObjectFormat;
  /** sha256 over the same staged bytes — the collision hedge for sha1 repos. */
  sha256: string;
}

const GIT_TIMEOUT_MS = 15_000;
const MAX_GIT_OUTPUT_BYTES = 64 * 1024 * 1024;

export class GitError extends Error {
  constructor(message: string, readonly gitArgs: string[]) {
    super(message);
    this.name = "GitError";
  }
}

function runGit(cwd: string, args: string[], input?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      args,
      {
        cwd,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: MAX_GIT_OUTPUT_BYTES,
        encoding: "buffer",
        windowsHide: true
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr.toString("utf8").trim();
          reject(new GitError(`git ${args[0]} failed${detail ? `: ${detail}` : `: ${error.message}`}`, args));
          return;
        }
        resolve(stdout);
      }
    );
    if (input !== undefined) {
      child.stdin?.end(input);
    } else {
      child.stdin?.end();
    }
  });
}

async function runGitText(cwd: string, args: string[], input?: Buffer): Promise<string> {
  return (await runGit(cwd, args, input)).toString("utf8").replace(/\r?\n$/, "");
}

/** Decode Git's raw `-z` path output without quoting or delimiter ambiguity. */
function decodeGitPaths(
  output: Buffer,
  gitArgs: string[],
  relevantNames?: ReadonlySet<string>
): string[] {
  if (output.length === 0) {
    return [];
  }
  if (output[output.length - 1] !== 0) {
    throw new GitError(`git ${gitArgs[0]} returned malformed NUL-delimited path output.`, gitArgs);
  }

  const paths: string[] = [];
  let start = 0;
  for (let end = 0; end < output.length; end += 1) {
    if (output[end] !== 0) {
      continue;
    }
    if (end === start) {
      throw new GitError(`git ${gitArgs[0]} returned an empty path.`, gitArgs);
    }
    const raw = output.subarray(start, end);
    try {
      // Git paths are byte strings. The public API uses JavaScript strings,
      // so a path outside UTF-8 cannot be represented faithfully.
      paths.push(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw));
    } catch {
      // Skipped only when the caller named the final components it cares
      // about and this path's is not one of them; otherwise fail closed so a
      // relevant file cannot escape.
      const base = raw.subarray(raw.lastIndexOf(0x2f) + 1).toString("utf8");
      if (!relevantNames || relevantNames.has(base)) {
        throw new GitError(`git ${gitArgs[0]} returned a path that is not valid UTF-8.`, gitArgs);
      }
    }
    start = end + 1;
  }
  return paths;
}

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Normalize a repo-relative path to forward slashes. */
export function toRepoRelative(root: string, absolutePath: string): string {
  return path.relative(root, absolutePath).split(path.sep).join("/");
}

/**
 * The enclosing git repository, or undefined when `cwd` is not inside one
 * (or git itself is unavailable). Decision records require a repository —
 * callers turn undefined into their own explicit, non-silent handling.
 */
/**
 * The full id of the last commit that changed `relativePath` (relative to
 * `cwd`), or undefined outside git, without history, or when no commit
 * touches the path.
 */
export async function lastCommitTouching(cwd: string, relativePath: string): Promise<string | undefined> {
  try {
    const commit = await runGitText(cwd, ["log", "-1", "--format=%H", "--", relativePath]);
    return /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(commit) ? commit : undefined;
  } catch {
    return undefined;
  }
}

export async function resolveGitRepo(cwd: string): Promise<GitRepoContext | undefined> {
  let root: string;
  try {
    root = await runGitText(cwd, ["rev-parse", "--show-toplevel"]);
  } catch {
    return undefined;
  }
  if (!root) {
    return undefined;
  }

  let objectFormat: GitObjectFormat = "sha1";
  try {
    const reported = await runGitText(cwd, ["rev-parse", "--show-object-format"]);
    if (reported === "sha256") {
      objectFormat = "sha256";
    }
  } catch {
    // Older git without --show-object-format only supports sha1.
  }

  // Canonicalize so path comparisons against caller-supplied paths agree:
  // Windows 8.3 short names (RUNNER~1) and macOS /var -> /private/var
  // symlinks otherwise make the same directory look like two.
  let canonicalRoot = path.resolve(root);
  try {
    canonicalRoot = await realpath(canonicalRoot);
  } catch {
    // Root reported by git but not resolvable — keep the resolved form.
  }

  return { root: canonicalRoot, objectFormat };
}

/**
 * Bind a file's current content exactly as git would stage it, or undefined
 * when the file does not exist (an explicit "absent" state for the record).
 *
 * The sha256 must cover the STAGED bytes, which differ from the on-disk bytes
 * when a clean filter or eol attribute applies. Hashing twice — once through
 * the attribute pipeline, once raw — detects that case cheaply; only then is
 * the object written to the odb to read the filtered bytes back (loose,
 * unreferenced, gc-collected).
 */
export async function bindFileAsStaged(
  repo: GitRepoContext,
  repoRelativePath: string
): Promise<GitFileBinding | undefined> {
  let raw: Buffer;
  try {
    raw = await readFile(path.join(repo.root, repoRelativePath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }

  const [filteredOid, rawOid] = await Promise.all([
    runGitText(repo.root, ["hash-object", "--stdin", `--path=${repoRelativePath}`], raw),
    runGitText(repo.root, ["hash-object", "--stdin", "--no-filters"], raw)
  ]);

  let stagedBytes = raw;
  if (filteredOid !== rawOid) {
    const writtenOid = await runGitText(
      repo.root,
      ["hash-object", "-w", "--stdin", `--path=${repoRelativePath}`],
      raw
    );
    stagedBytes = await runGit(repo.root, ["cat-file", "blob", writtenOid]);
  }

  return {
    path: repoRelativePath,
    blobOid: filteredOid,
    objectFormat: repo.objectFormat,
    sha256: sha256Hex(stagedBytes)
  };
}

/** Blob OID of `path` at `ref`, or undefined when absent there. */
export async function blobOidAtRef(
  repo: GitRepoContext,
  ref: string,
  repoRelativePath: string
): Promise<string | undefined> {
  try {
    return await runGitText(repo.root, ["rev-parse", `${ref}:${repoRelativePath}`]);
  } catch {
    return undefined;
  }
}

/** Raw content of a blob by OID. */
export async function readBlob(repo: GitRepoContext, oid: string): Promise<Buffer> {
  return runGit(repo.root, ["cat-file", "blob", oid]);
}

/** Repo-relative paths that differ between two committed revisions. */
export async function changedPaths(
  repo: GitRepoContext,
  baseRef: string,
  headRef: string,
  relevantNames?: ReadonlySet<string>
): Promise<string[]> {
  const args = [
    "diff",
    "--name-only",
    "-z",
    "--no-renames",
    baseRef,
    headRef,
    "--"
  ];
  return decodeGitPaths(await runGit(repo.root, args), args, relevantNames);
}

/** Repo-relative paths under `prefix` present in the tree at `ref`. */
export async function pathsAtRef(repo: GitRepoContext, ref: string, prefix: string): Promise<string[]> {
  const args = ["ls-tree", "-r", "--name-only", "-z", ref, "--", prefix];
  let output: Buffer;
  try {
    output = await runGit(repo.root, args);
  } catch {
    return [];
  }
  return decodeGitPaths(output, args);
}

/**
 * Every file in the working tree that git tracks or could track (tracked plus
 * untracked-but-not-ignored), as repository-relative POSIX paths below `cwd`,
 * from ONE git invocation. A tracked file that was deleted from disk is still
 * listed; callers check existence. Rejects when `cwd` is not in a repository
 * or git fails. Paths that are not valid UTF-8 are skipped unless their final
 * component is in `relevantNames`, in which case the call rejects.
 */
/**
 * Paths of the gitlinks (submodules) recorded in the index of the repository
 * that contains `cwd`, relative to `cwd`.
 */
export async function listGitlinks(cwd: string): Promise<string[]> {
  const args = ["ls-files", "-z", "--stage"];
  const output = (await runGit(cwd, args)).toString("utf8");
  const gitlinks: string[] = [];
  for (const record of output.split("\0")) {
    // "<mode> <object> <stage>\t<path>"
    const tab = record.indexOf("\t");
    if (tab !== -1 && record.startsWith("160000 ")) {
      gitlinks.push(record.slice(tab + 1));
    }
  }
  return gitlinks;
}

export async function listWorkingTreeFiles(
  cwd: string,
  relevantNames?: ReadonlySet<string>
): Promise<string[]> {
  const args = ["ls-files", "-z", "--cached", "--others", "--exclude-standard"];
  return decodeGitPaths(await runGit(cwd, args), args, relevantNames);
}

/** Resolve a revision expression to a full commit id, or undefined. */
export async function resolveCommit(repo: GitRepoContext, ref: string): Promise<string | undefined> {
  try {
    return await runGitText(repo.root, ["rev-parse", "--verify", `${ref}^{commit}`]);
  } catch {
    return undefined;
  }
}
