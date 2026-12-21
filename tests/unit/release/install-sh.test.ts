import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { archiveFolder, archiveName, CHECKSUMS_FILE } from "../../../scripts/release-assets.ts";
import { PLATFORM_TARGETS } from "../../../src/native/platform.ts";
import { REPO_ROOT } from "../../lib/paths.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine.
setDefaultTimeout(30_000);

// install/install.sh run against fixture releases: a local server stands in for both the release
// downloads (--base-url) and the GitHub API (--api-url), so no test reaches the network.

const SCRIPT = path.join(REPO_ROOT, "install", "install.sh");
const UNIX_TARGETS = PLATFORM_TARGETS.filter((t) => t.os !== "win32").map((t) => t.target);

let root: string;
let releases: string;
let server: ReturnType<typeof Bun.serve>;
/** What the stub API answers: the release list, newest first, and the latest stable release, or null for none. */
let api: { releases: { tag_name: string; prerelease: boolean }[]; latest: string | null };

/** Writes the fixture release `tag`: an archive per Unix target whose code-graph prints its target and the tag, and SHA256SUMS over them. */
function makeRelease(tag: string): string {
  const folder = path.join(releases, tag);
  const staging = mkdtempSync(path.join(root, "staging-"));
  mkdirSync(folder, { recursive: true });
  const sums: string[] = [];
  for (const target of UNIX_TARGETS) {
    const top = path.join(staging, archiveFolder(target));
    mkdirSync(top, { recursive: true });
    writeFileSync(path.join(top, "code-graph"), `#!/bin/sh\necho "code-graph ${target} ${tag}"\n`);
    chmodSync(path.join(top, "code-graph"), 0o755);
    writeFileSync(path.join(top, `code-graph.${target}.node`), "addon");
    const archive = path.join(folder, archiveName(target));
    const tar = Bun.spawnSync(["tar", "-czf", archive, archiveFolder(target)], { cwd: staging });
    if (tar.exitCode !== 0) throw new Error(tar.stderr.toString());
    sums.push(`${createHash("sha256").update(readFileSync(archive)).digest("hex")}  ${archiveName(target)}`);
  }
  writeFileSync(path.join(folder, CHECKSUMS_FILE), `${sums.join("\n")}\n`);
  rmSync(staging, { recursive: true, force: true });
  return folder;
}

const releaseUrl = (): string => `http://127.0.0.1:${server.port}/download`;
const apiUrl = (): string => `http://127.0.0.1:${server.port}/api`;

type Run = { exitCode: number; stdout: string; stderr: string };

/** Runs install.sh with `args`, HOME at `home`, and PATH led by `stubs` when given; no proxy reaches it. */
async function install(args: string[], options: { stubs?: string; path?: string } = {}): Promise<Run> {
  const child = Bun.spawn(["sh", SCRIPT, ...args], {
    env: { PATH: [options.stubs, options.path ?? process.env.PATH].filter(Boolean).join(":"), HOME: path.join(root, "home"), TMPDIR: root },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { exitCode, stdout, stderr };
}

/** A folder of stub commands, `uname` answering `os` and `arch`, and `ldd` printing `ldd` when given. */
function stubs(os: string, arch: string, ldd?: string): string {
  const folder = mkdtempSync(path.join(root, "stubs-"));
  writeFileSync(path.join(folder, "uname"), `#!/bin/sh\ncase "$1" in -s) echo ${os} ;; -m) echo ${arch} ;; *) echo ${os} ;; esac\n`);
  chmodSync(path.join(folder, "uname"), 0o755);
  if (ldd !== undefined) {
    writeFileSync(path.join(folder, "ldd"), `#!/bin/sh\necho "${ldd}"\n`);
    chmodSync(path.join(folder, "ldd"), 0o755);
  }
  return folder;
}

const binary = (prefix: string): string => path.join(prefix, "bin", "code-graph");
const versionFolder = (prefix: string, version: string): string => path.join(prefix, "lib", "code-graph", version);

/** What the installed command prints. */
function runInstalled(prefix: string): string {
  const result = Bun.spawnSync([binary(prefix)]);
  expect(result.exitCode).toBe(0);
  return result.stdout.toString().trim();
}

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/api/releases") return Response.json(api.releases);
      if (pathname === "/api/releases/latest") {
        return api.latest === null ? Response.json({ message: "Not Found" }, { status: 404 }) : Response.json({ tag_name: api.latest, prerelease: false, assets: [{ name: "x" }] });
      }
      if (pathname.startsWith("/download/")) {
        const file = path.join(releases, pathname.slice("/download/".length));
        if (file.startsWith(releases) && existsSync(file)) return new Response(Bun.file(file));
      }
      return new Response("Not Found", { status: 404 });
    },
  });
});
afterAll(() => server.stop(true));

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "code-graph-install-sh-"));
  releases = path.join(root, "releases");
  mkdirSync(path.join(root, "home"));
  api = { releases: [], latest: null };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("install.sh installs a release", () => {
  test("from a file:// --base-url, into <prefix>/lib/code-graph/<version>/, with current and bin/code-graph linked, and the command runs", async () => {
    makeRelease("v0.1.0-dev.18.gh52");
    const prefix = path.join(root, "prefix");
    const result = await install(["--version", "0.1.0-dev.18.gh52", "--prefix", prefix, "--base-url", `file://${releases}`]);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(existsSync(path.join(versionFolder(prefix, "0.1.0-dev.18.gh52"), "code-graph"))).toBe(true);
    expect(readlinkSync(path.join(prefix, "lib", "code-graph", "current"))).toBe("0.1.0-dev.18.gh52");
    expect(lstatSync(binary(prefix)).isSymbolicLink()).toBe(true);
    expect(runInstalled(prefix)).toMatch(/^code-graph (darwin|linux)-\S+ v0\.1\.0-dev\.18\.gh52$/);
    expect(result.stdout).toContain(`Installed code-graph 0.1.0-dev.18.gh52`);
    expect(result.stdout).toContain(`${prefix}/bin is not on your PATH`);
    expect(result.stdout).toContain(`export PATH="${prefix}/bin:$PATH"`);
  });

  test("defaults the prefix to $HOME/.local and prints no PATH line when its bin is on PATH", async () => {
    makeRelease("v1.0.0");
    const prefix = path.join(root, "home", ".local");
    const result = await install(["--version", "1.0.0", "--base-url", releaseUrl()], { path: `${prefix}/bin:${process.env.PATH}` });
    expect(result.exitCode).toBe(0);
    expect(runInstalled(prefix)).toEndWith(" v1.0.0");
    expect(result.stdout).not.toContain("not on your PATH");
  });

  test("a second version moves current and keeps the first; the same version again replaces its folder whole", async () => {
    makeRelease("v1.0.0");
    makeRelease("v1.1.0");
    const prefix = path.join(root, "prefix");
    expect((await install(["--version", "1.0.0", "--prefix", prefix, "--base-url", releaseUrl()])).exitCode).toBe(0);
    expect((await install(["--version", "1.1.0", "--prefix", prefix, "--base-url", releaseUrl()])).exitCode).toBe(0);
    expect(runInstalled(prefix)).toEndWith(" v1.1.0");
    expect(existsSync(versionFolder(prefix, "1.0.0"))).toBe(true);
    writeFileSync(path.join(versionFolder(prefix, "1.1.0"), "stale"), "");
    expect((await install(["--version", "1.1.0", "--prefix", prefix, "--base-url", releaseUrl()])).exitCode).toBe(0);
    expect(existsSync(path.join(versionFolder(prefix, "1.1.0"), "stale"))).toBe(false);
    expect(runInstalled(prefix)).toEndWith(" v1.1.0");
  });
});

describe("install.sh checks the archive against SHA256SUMS", () => {
  const expectNothingInstalled = (result: Run, prefix: string, version: string): void => {
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("nothing was installed");
    expect(existsSync(binary(prefix))).toBe(false);
    expect(existsSync(versionFolder(prefix, version))).toBe(false);
  };

  test("a tampered archive stops the install, leaving no bin/code-graph and no version folder", async () => {
    const folder = makeRelease("v1.0.0");
    for (const target of UNIX_TARGETS) writeFileSync(path.join(folder, archiveName(target)), "tampered", { flag: "a" });
    const prefix = path.join(root, "prefix");
    const result = await install(["--version", "1.0.0", "--prefix", prefix, "--base-url", releaseUrl()]);
    expectNothingInstalled(result, prefix, "1.0.0");
    expect(result.stderr).toContain("does not match its SHA-256");
  });

  test("a SHA256SUMS without the archive's line stops the install, leaving no bin/code-graph and no version folder", async () => {
    const folder = makeRelease("v1.0.0");
    writeFileSync(path.join(folder, CHECKSUMS_FILE), `${"0".repeat(64)}  something-else.tar.gz\n`);
    const prefix = path.join(root, "prefix");
    const result = await install(["--version", "1.0.0", "--prefix", prefix, "--base-url", releaseUrl()]);
    expectNothingInstalled(result, prefix, "1.0.0");
    expect(result.stderr).toContain("has no line for code-graph-");
  });

  test("a release with no such tag fails, naming the URL", async () => {
    const prefix = path.join(root, "prefix");
    const result = await install(["--version", "9.9.9", "--prefix", prefix, "--base-url", releaseUrl()]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain(`could not download ${releaseUrl()}/v9.9.9/code-graph-`);
    expect(existsSync(binary(prefix))).toBe(false);
  });
});

describe("install.sh picks the release", () => {
  const run = (args: string[]): Promise<Run> => install([...args, "--prefix", path.join(root, "prefix"), "--base-url", releaseUrl(), "--api-url", apiUrl()]);

  test("--dev installs the newest prerelease the API lists", async () => {
    makeRelease("v0.2.0-dev.5");
    api.releases = [
      { tag_name: "v0.2.0", prerelease: false },
      { tag_name: "v0.2.0-dev.5", prerelease: true },
      { tag_name: "v0.2.0-dev.4", prerelease: true },
    ];
    const result = await run(["--dev"]);
    expect(result.stderr).toBe("");
    expect(runInstalled(path.join(root, "prefix"))).toEndWith(" v0.2.0-dev.5");
  });

  test("--dev with no prerelease fails, naming --version", async () => {
    api.releases = [{ tag_name: "v0.2.0", prerelease: false }];
    const result = await run(["--dev"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("no dev prerelease");
    expect(result.stderr).toContain("--version X");
  });

  test("with neither --version nor --dev, the API's latest release", async () => {
    makeRelease("v0.3.0");
    api.latest = "v0.3.0";
    const result = await run([]);
    expect(result.stderr).toBe("");
    expect(runInstalled(path.join(root, "prefix"))).toEndWith(" v0.3.0");
  });

  test("with no stable release yet, the default fails, naming --dev", async () => {
    api.releases = [{ tag_name: "v0.2.0-dev.5", prerelease: true }];
    const result = await run([]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("no stable release");
    expect(result.stderr).toContain("--dev");
    expect(existsSync(binary(path.join(root, "prefix")))).toBe(false);
  });

  test("--version and --dev together are refused", async () => {
    const result = await run(["--version", "1.0.0", "--dev"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("give one");
  });

  test("a version that is not a release version is refused before anything is written", async () => {
    const result = await run(["--version", ".."]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("is not v<version>");
    expect(existsSync(path.join(root, "prefix"))).toBe(false);
  });
});

describe("install.sh detects the target", () => {
  const run = (stubFolder: string): Promise<Run> => install(["--version", "1.0.0", "--prefix", path.join(root, "prefix"), "--base-url", releaseUrl()], { stubs: stubFolder });

  for (const [os, arch, ldd, target] of [
    ["Darwin", "arm64", undefined, "darwin-arm64"],
    ["Darwin", "x86_64", undefined, "darwin-x64"],
    ["Linux", "x86_64", "ldd (GNU libc) 2.39", "linux-x64-gnu"],
    ["Linux", "aarch64", "ldd (GNU libc) 2.39", "linux-arm64-gnu"],
    ["Linux", "x86_64", "musl libc (x86_64)", "linux-x64-musl"],
  ] as const) {
    test(`${os} ${arch}${ldd ? ` with ${ldd}` : ""} installs ${target}`, async () => {
      makeRelease("v1.0.0");
      const result = await run(stubs(os, arch, ldd));
      expect(result.stderr).toBe("");
      expect(runInstalled(path.join(root, "prefix"))).toBe(`code-graph ${target} v1.0.0`);
    });
  }

  for (const [os, arch, ldd] of [
    ["FreeBSD", "amd64", undefined],
    ["Linux", "aarch64", "musl libc (aarch64)"],
    ["Darwin", "ppc", undefined],
  ] as const) {
    test(`${os} ${arch}${ldd ? ` with ${ldd}` : ""} is refused, naming the supported targets`, async () => {
      makeRelease("v1.0.0");
      const result = await run(stubs(os, arch, ldd));
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain(`no code-graph build for ${os} ${arch}`);
      expect(result.stderr).toContain(UNIX_TARGETS.join(", "));
      expect(existsSync(binary(path.join(root, "prefix")))).toBe(false);
    });
  }
});

describe("install.sh's usage", () => {
  test("--help prints the options and exits 0", async () => {
    const result = await install(["--help"]);
    expect(result.exitCode).toBe(0);
    for (const option of ["--version X", "--dev", "--prefix DIR", "--base-url URL", "--api-url URL"]) expect(result.stdout).toContain(option);
  });

  test("an unknown option exits non-zero, pointing at --help", async () => {
    const result = await install(["--frobnicate"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("unknown option --frobnicate; see --help");
  });
});
