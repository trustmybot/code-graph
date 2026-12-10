// The benchmark's set (trustmybot/tmb#244): "Every repo is at a fixed commit, tmb's own included"
// (CODE_GRAPH.md, Benchmark). A repo measured at a moving ref would move its scores with no change
// to the graph.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { BENCH_REPOS, locate, TMB_PIN } from "./repos.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const FULL_SHA = /^[0-9a-f]{40}$/;

describe("every repo is at a fixed commit", () => {
  test("each repo of the set names a full commit, never a branch or HEAD", () => {
    for (const r of BENCH_REPOS) expect(r.pinned.commit).toMatch(FULL_SHA);
  });

  test("tmb is measured at its pin, fetched at that commit, not at HEAD", () => {
    const tmb = BENCH_REPOS.find((r) => r.repo === "tmb");
    expect(tmb?.pinned).toBe(TMB_PIN);
    const where = tmb === undefined ? { error: "no tmb" } : locate(tmb);
    // A copy that is missing or at another commit is an error to report, never a fall back to HEAD.
    if ("error" in where) expect(where.error).toContain(TMB_PIN.commit.slice(0, 7));
    else expect(where.ref).toBe(TMB_PIN.commit);
  });

  test("the Python repos are flask, datasette, requests, rich and httpx, each at its release commit", () => {
    const python = Object.fromEntries(BENCH_REPOS.filter((r) => r.language === "python").map((r) => [r.repo, r.pinned.commit]));
    expect(python).toEqual({
      flask: "49943b5a94413a530761350f04e896f76e8d620e",
      datasette: "b91f2668004b3c115a8672474739a88f08945605",
      requests: "6e83187b8feb273ed4c6cdab5efd8d54901dfab3",
      rich: "6ac483cbea39cab124dfd3483bba70ffafb71050",
      httpx: "c894c553dbbc6ecc25843d9ea8159a1e826f01d3",
    });
  });
});
