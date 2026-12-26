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

function guard(script: string, stub: { version?: string; scanExit?: number } = {}) {
  const run = spawnSync("bash", [join(SCRIPTS, script)], {
    cwd: repo,
    env: env({ STUB_VERSION: stub.version ?? "8.30.1", STUB_EXIT: String(stub.scanExit ?? 0) }),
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
    '#!/bin/sh\nif [ "$1" = version ]; then echo "$STUB_VERSION"; exit 0; fi\necho "$@" >> "$STUB_LOG"\nexit "$STUB_EXIT"\n',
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
  describe("in a repo that does not pin gitleaks", () => {
    it("passes, scans, and says the version was not compared", () => {
      const result = guard(script);

      expect(result.failures).toEqual([]);
      expect(result.exit).toBe(0);
      expect(result.versionSkips).toHaveLength(1);
      expect(result.scans).toContainEqual(expect.stringContaining("--staged"));
    });

    it.each([
      ["finds a secret", 1],
      ["breaks", 2],
    ])("still blocks when the scan %s", (_case, scanExit) => {
      const result = guard(script, { scanExit });

      expect(result.exit).toBe(1);
      expect(result.failures).toHaveLength(1);
    });

    it("still blocks when gitleaks reports no usable version", () => {
      const result = guard(script, { version: "dev build" });

      expect(result.exit).toBe(1);
      expect(result.failures).toHaveLength(1);
    });

    it("does not take the guard's own files as a sign that CI reads a pin", () => {
      write(".github/pre-deploy-guard/scripts/run-checks.sh", "cat .gitleaks-version\n");
      git("add", ".github");

      expect(guard(script).exit).toBe(0);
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
      ["another version", "8.18.4\n"],
      ["an empty pin", ""],
      ["a pin that is not a bare semver", "latest\n"],
    ])("blocks on %s", (_case, pin) => {
      write(".gitleaks-version", pin);

      expect(guard(script).exit).toBe(1);
    });

    it("blocks when git tracks the pin but the file is gone", () => {
      write(".gitleaks-version", "8.30.1\n");
      git("add", ".gitleaks-version");
      rmSync(join(repo, ".gitleaks-version"));

      expect(guard(script).exit).toBe(1);
    });

    it.each([".github/workflows/ci.yml", ".github/scripts/scan.sh"])(
      "blocks when the pin was removed but %s still reads it",
      (reader) => {
        write(reader, "version=$(cat .gitleaks-version)\n");
        git("add", ".github");

        expect(guard(script).exit).toBe(1);
      },
    );

    it.each([
      ["a broken symlink", (path: string) => symlinkSync("missing", path)],
      ["a directory", (path: string) => mkdirSync(path)],
    ])("blocks when the pin is %s", (_case, create) => {
      create(join(repo, ".gitleaks-version"));

      expect(guard(script).exit).toBe(1);
    });
  });
});

it("run-checks.sh scans the unpushed commits of a repo that does not pin gitleaks", () => {
  git("checkout", "-q", "-b", "feature");
  write("b.txt", "b\n");
  git("add", "b.txt");
  git("commit", "-q", "-m", "second");

  const result = guard("run-checks.sh");

  expect(result.exit).toBe(0);
  expect(result.scans).toContainEqual(expect.stringContaining("--log-opts=main..HEAD"));
});
