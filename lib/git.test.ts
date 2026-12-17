import { describe, expect, test, beforeEach, afterEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import {
  branchFor,
  ensureMirror,
  ensureWorktree,
  mirrorPath,
  resolveSourceSha,
  sourceRef,
  snapshotWorktree,
  sourceRepo,
  syncMirror,
} from "./git";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_TERMINAL_PROMPT: "0",
};

let dir: string;
let savedEnv: Record<string, string | undefined>;

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { encoding: "utf8", cwd, env: GIT_ENV }).trim();
}

/** Build a fixture source repo with one branch + one commit; return its path. */
function makeSource(): { src: string; sha: string } {
  const src = mkdtempSync(join(tmpdir(), "veyra-src-"));
  git(["init", "-b", "feat/builder-prereqs"], src);
  git(["commit", "--allow-empty", "-m", "base"], src);
  const sha = git(["rev-parse", "HEAD"], src);
  return { src, sha };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "veyra-git-test-"));
  savedEnv = {
    BUILDER_DATA_DIR: process.env.BUILDER_DATA_DIR,
    BUILDER_MIRROR_PATH: process.env.BUILDER_MIRROR_PATH,
    BUILDER_SOURCE_REPO: process.env.BUILDER_SOURCE_REPO,
    BUILDER_SOURCE_REF: process.env.BUILDER_SOURCE_REF,
    VEYRA_PATH: process.env.VEYRA_PATH,
  };
  process.env.BUILDER_DATA_DIR = join(dir, "data");
  delete process.env.BUILDER_MIRROR_PATH;
  delete process.env.BUILDER_SOURCE_REPO;
  delete process.env.BUILDER_SOURCE_REF;
  delete process.env.VEYRA_PATH;
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("source configuration", () => {
  test("sourceRepo defaults to the local checkout, sourceRef is explicit", () => {
    expect(sourceRepo().endsWith("Modern-Clickup")).toBe(true);
    expect(sourceRef()).toBe("feat/builder-prereqs");
  });

  test("BUILDER_SOURCE_REPO + BUILDER_SOURCE_REF override defaults", () => {
    process.env.BUILDER_SOURCE_REPO = "https://example.com/org/repo.git";
    process.env.BUILDER_SOURCE_REF = "master";
    expect(sourceRepo()).toBe("https://example.com/org/repo.git");
    expect(sourceRef()).toBe("master");
  });
});

describe("mirror sync", () => {
  test("ensureMirror clones, then picks up new source commits on re-entry", () => {
    const { src, sha } = makeSource();
    process.env.BUILDER_SOURCE_REPO = src;

    const mirror = ensureMirror();
    expect(mirror).toBe(mirrorPath());
    expect(resolveSourceSha(mirror)).toBe(sha);

    // New commit lands on the source branch; the next ensureMirror fetches it.
    git(["commit", "--allow-empty", "-m", "second"], src);
    const sha2 = git(["rev-parse", "HEAD"], src);
    expect(sha2).not.toBe(sha);

    ensureMirror();
    expect(resolveSourceSha(mirror)).toBe(sha2);

    // The clone seeds one local branch (the source HEAD); the fetch must
    // not move it — only refs/remotes/origin/* advances. A fetch that
    // rewrote refs/heads could move a checked-out org branch mid-run.
    const heads = execFileSync("git", ["--git-dir", mirror, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"], {
      encoding: "utf8",
    });
    expect(heads.trim()).toBe(`refs/heads/feat/builder-prereqs ${sha}`);
  });

  test("resolveSourceSha fails closed on a missing ref", () => {
    const { src } = makeSource();
    process.env.BUILDER_SOURCE_REPO = src;
    process.env.BUILDER_SOURCE_REF = "no-such-branch";
    const mirror = ensureMirror();
    expect(() => resolveSourceSha(mirror)).toThrow(/not found in mirror/);
  });

  test("syncMirror on a missing mirror clones it", () => {
    const { src, sha } = makeSource();
    process.env.BUILDER_SOURCE_REPO = src;
    const mirror = syncMirror();
    expect(resolveSourceSha(mirror)).toBe(sha);
  });
});

describe("worktree baselines", () => {
  test("new org branches from the source SHA; existing orgs never move", () => {
    const { src, sha } = makeSource();
    process.env.BUILDER_SOURCE_REPO = src;
    ensureMirror();

    const a = ensureWorktree("acme");
    expect(a.branch).toBe(branchFor("acme"));
    expect(git(["rev-parse", "HEAD"], a.path)).toBe(sha);

    // Source advances; a second provision of the same slug is a no-op.
    git(["commit", "--allow-empty", "-m", "second"], src);
    const sha2 = git(["rev-parse", "HEAD"], src);
    const a2 = ensureWorktree("acme");
    expect(a2.path).toBe(a.path);
    expect(git(["rev-parse", "HEAD"], a2.path)).toBe(sha);

    // But a NEW org branches from the new SHA.
    const b = ensureWorktree("globex");
    expect(git(["rev-parse", "HEAD"], b.path)).toBe(sha2);
  });
});

describe("snapshotWorktree", () => {
  test("captures tracked modifications/deletions/untracked files without moving HEAD, index, or worktree", () => {
    const repo = join(dir, "snap-repo");
    mkdirSync(repo, { recursive: true });
    git(["init", "-q"], repo);
    git(["config", "user.email", "test@example.com"], repo);
    git(["config", "user.name", "Test"], repo);
    writeFileSync(join(repo, "keep.txt"), "base\n");
    writeFileSync(join(repo, "delete-me.txt"), "gone soon\n");
    git(["add", "-A"], repo);
    git(["commit", "-qm", "baseline"], repo);
    const head = git(["rev-parse", "HEAD"], repo);

    // Clean tree -> null (nothing to preserve), no ref created.
    expect(snapshotWorktree(repo, { ref: "refs/veyra/snapshots/clean" })).toBeNull();

    writeFileSync(join(repo, "keep.txt"), "modified\n");
    writeFileSync(join(repo, "untracked.txt"), "new file\n");
    git(["rm", "-q", "delete-me.txt"], repo);

    const snap = snapshotWorktree(repo, {
      ref: "refs/veyra/snapshots/test/attempt-0",
      message: "test snapshot",
    });
    expect(snap).not.toBeNull();
    expect(snap!.baseSha).toBe(head);
    expect(snap!.commitSha).not.toBe(head);
    // Ref points at snapshot commit; contents are the working tree state.
    expect(git(["rev-parse", snap!.ref], repo)).toBe(snap!.commitSha);
    expect(git(["show", `${snap!.ref}:keep.txt`], repo)).toBe("modified");
    expect(git(["show", `${snap!.ref}:untracked.txt`], repo)).toBe("new file");
    expect(() => git(["show", `${snap!.ref}:delete-me.txt`], repo)).toThrow();
    // HEAD and working tree/index remain untouched (still dirty on the branch).
    expect(git(["rev-parse", "HEAD"], repo)).toBe(head);
    expect(readFileSync(join(repo, "keep.txt"), "utf8")).toBe("modified\n");
    expect(git(["status", "--porcelain"], repo)).toContain(" M keep.txt");
  });
});
