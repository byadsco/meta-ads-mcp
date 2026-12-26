import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), "..", ".github", "pre-deploy-guard", "scripts");

/**
 * The guard is installed once and runs in every repo that opts in, and not all
 * of them pin gitleaks in `.gitleaks-version`. These tests run the real scripts
 * in throwaway repos. Only the gitleaks binary is a stub, because its version
 * and its verdict are the inputs under test.
 */
let base: string;
let repo: string;
let scanLog: string;

/** No inherited GIT_* variable or user config may point git at another repo. */
function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  return {
    ...inherited,
    PATH: `${join(base, "bin")}:${process.env.PATH}`,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
    STUB_LOG: scanLog,
    ...extra,
  };
}

function git(...args: string[]): void {
  execFileSync("git", args, { cwd: repo, env: env(), stdio: "pipe" });
}

function write(path: string, content: string): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), content);
}

function commitPin(): void {
  write(".gitleaks-version", "8.30.1\n");
  git("add", ".gitleaks-version");
  git("commit", "-q", "-m", "pin");
}

function guard(script: string, stub: { version?: string; versionExit?: number; scanExit?: number } = {}) {
  const run = spawnSync("bash", [join(SCRIPTS, script)], {
    cwd: repo,
    env: env({
      STUB_VERSION: stub.version ?? "8.30.1",
      STUB_VERSION_EXIT: String(stub.versionExit ?? 0),
      STUB_EXIT: String(stub.scanExit ?? 0),
    }),
    encoding: "utf8",
  });
  const lines = run.stdout.split("\n");
  return {
    exit: run.status,
    failures: lines.filter((l) => l.startsWith("[FAIL]")),
    versionSkips: lines.filter((l) => l.startsWith("[SKIP]") && l.includes("gitleaks version")),
    scans: existsSync(scanLog) ? readFileSync(scanLog, "utf8").trim().split("\n") : [],
  };
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "guard-pin-"));
  repo = join(base, "repo");
  scanLog = join(base, "scans.log");
  mkdirSync(repo);
  mkdirSync(join(base, "bin"));
  writeFileSync(
    join(base, "bin", "gitleaks"),
    '#!/bin/sh\nif [ "$1" = version ]; then echo "$STUB_VERSION"; exit "$STUB_VERSION_EXIT"; fi\necho "$@" >> "$STUB_LOG"\nexit "$STUB_EXIT"\n',
    { mode: 0o755 },
  );
  git("init", "-q", "-b", "main");
  write("a.txt", "a\n");
  git("add", "a.txt");
  git("commit", "-q", "-m", "first");
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe.each(["quick-checks.sh", "run-checks.sh"])("%s", (script) => {
  function expectBlockedBy(reason: string, stub?: Parameters<typeof guard>[1]) {
    const result = guard(script, stub);

    expect(result.failures).toEqual([expect.stringContaining(reason)]);
    expect(result.exit).toBe(1);
    return result;
  }

  function expectPinRequired(): void {
    expect(expectBlockedBy("pin missing").versionSkips).toEqual([]);
  }

  describe("in a repo that never pinned gitleaks", () => {
    function expectSkippedComparison(): void {
      const result = guard(script);

      expect(result.failures).toEqual([]);
      expect(result.exit).toBe(0);
      expect(result.versionSkips).toHaveLength(1);
      expect(result.scans).toContainEqual(expect.stringContaining("--staged"));
    }

    it("passes, scans, and says the version was not compared", () => {
      expectSkippedComparison();
    });

    it("does the same before the first commit", () => {
      rmSync(join(repo, ".git"), { recursive: true });
      git("init", "-q", "-b", "main");
      git("add", "a.txt");

      expectSkippedComparison();
    });

    it("does the same when origin/HEAD points to a branch that is gone", () => {
      git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/gone");

      expectSkippedComparison();
    });

    it("does the same with a detached HEAD", () => {
      git("checkout", "-q", "--detach");

      expectSkippedComparison();
    });

    it.each(["trial", "origin/main"])("ignores a pin that only the local branch %s has", (branch) => {
      git("checkout", "-q", "-b", branch);
      commitPin();
      git("checkout", "-q", "main");

      expectSkippedComparison();
    });

    it.each([
      ["finds a secret", 1, "reported findings"],
      ["breaks", 2, "errored"],
    ])("still blocks when the scan %s", (_case, scanExit, reason) => {
      expectBlockedBy(reason, { scanExit });
    });

    it.each([
      ["prints no usable version", { version: "dev build" }],
      ["prints a version but fails", { versionExit: 2 }],
    ])("still blocks when gitleaks %s", (_case, stub) => {
      expectBlockedBy("could not read a version", stub);
    });

    it.each(["ls-files", "symbolic-ref", "show-ref", "log"])("blocks when git %s fails, because the pin may exist", (command) => {
      writeFileSync(
        join(base, "bin", "git"),
        `#!/bin/sh\ncase "$*" in "${command}"*) exit 128 ;; esac\nPATH="\${PATH#*:}" exec git "$@"\n`,
        { mode: 0o755 },
      );

      expectPinRequired();
    });
  });

  describe("in a repo that pins gitleaks", () => {
    it("passes without a skip when the versions match", () => {
      write(".gitleaks-version", "8.30.1\n");

      const result = guard(script);

      expect(result.exit).toBe(0);
      expect(result.versionSkips).toEqual([]);
    });

    it.each([
      ["another version", "8.18.4\n", "version mismatch"],
      ["an empty pin", "", "bare semver"],
      ["a pin that is not a bare semver", "latest\n", "bare semver"],
    ])("blocks on %s", (_case, pin, reason) => {
      write(".gitleaks-version", pin);

      expectBlockedBy(reason);
    });

    it.each([
      ["only from disk", () => rmSync(join(repo, ".gitleaks-version"))],
      ["in the index", () => git("rm", "-q", ".gitleaks-version")],
      [
        "in a commit",
        () => {
          git("rm", "-q", ".gitleaks-version");
          git("commit", "-q", "-m", "drop the pin");
        },
      ],
    ])("blocks when the pin was deleted %s", (_case, remove) => {
      commitPin();
      remove();

      expectPinRequired();
    });

    it("blocks when a merge kept the side without the pin", () => {
      git("checkout", "-q", "-b", "pinned");
      commitPin();
      git("checkout", "-q", "main");
      git("merge", "-q", "--no-ff", "-s", "ours", "-m", "merge", "pinned");

      expectPinRequired();
    });

    it("blocks when the pin was staged but never committed, and is gone from disk", () => {
      write(".gitleaks-version", "8.30.1\n");
      git("add", ".gitleaks-version");
      rmSync(join(repo, ".gitleaks-version"));

      expectPinRequired();
    });

    it.each(["origin/main", "origin/master"])("blocks on a branch older than the pin in %s", (remote) => {
      git("checkout", "-q", "-b", "newer");
      commitPin();
      git("update-ref", `refs/remotes/${remote}`, "HEAD");
      git("checkout", "-q", "main");

      expectPinRequired();
    });

    it("is not misled by a tag named like the remote branch", () => {
      git("tag", "origin/main");
      git("checkout", "-q", "-b", "newer");
      commitPin();
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      git("checkout", "-q", "main");

      expectPinRequired();
    });

    it("blocks when the commit of a remote branch cannot be read", () => {
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      git("checkout", "-q", "-b", "newer");
      commitPin();
      git("update-ref", "refs/remotes/origin/master", "HEAD");
      const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, env: env(), encoding: "utf8" }).trim();
      git("checkout", "-q", "main");
      rmSync(join(repo, ".git", "objects", commit.slice(0, 2), commit.slice(2)));

      expectPinRequired();
    });

    it.each([
      ["a remote branch", () => write(".git/refs/remotes/origin/master", "garbage\n")],
      [
        "the branch origin/HEAD points to",
        () => {
          git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
          write(".git/refs/remotes/origin/trunk", "garbage\n");
        },
      ],
    ])("blocks when %s is corrupt, because the pin may be there", (_case, corrupt) => {
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      corrupt();

      expectPinRequired();
    });

    it("blocks on a branch older than the pin in a default branch with another name", () => {
      git("checkout", "-q", "-b", "newer");
      commitPin();
      git("update-ref", "refs/remotes/origin/trunk", "HEAD");
      git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
      git("checkout", "-q", "main");

      expectPinRequired();
    });

    it.each([
      ["a broken symlink", (path: string) => symlinkSync("missing", path)],
      ["a directory", (path: string) => mkdirSync(path)],
    ])("blocks when the pin is %s", (_case, create) => {
      create(join(repo, ".gitleaks-version"));

      expectPinRequired();
    });
  });
});

it("run-checks.sh scans the unpushed commits of a repo that never pinned gitleaks", () => {
  git("checkout", "-q", "-b", "feature");
  write("b.txt", "b\n");
  git("add", "b.txt");
  git("commit", "-q", "-m", "second");

  const result = guard("run-checks.sh");

  expect(result.exit).toBe(0);
  expect(result.scans).toContainEqual(expect.stringContaining("--log-opts=main..HEAD"));
});
