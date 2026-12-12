// The override rule's outside-override step (src/languages/python/rules/override.ts) asks pyright
// several questions for a call `recv.m(...)` that pyright answers with a method declared outside
// the repo. When no class of the repo defines a method named `m` in its own body, no override can
// be a candidate, so the rule answers none before it asks anything: the facts it reads are the
// repo's method names (PythonFacts.methodNamesOfRepo) and where the declarations live, no more.
import { describe, expect, test } from "bun:test";
import type { PythonFacts } from "../../src/languages/python/facts.ts";
import type { NamedCall, RuleContext } from "../../src/languages/python/rules/contract.ts";
import { overrideRule } from "../../src/languages/python/rules/override.ts";
import { EXTERNAL } from "../../src/languages/python/rules/shared.ts";
import { NODE, type ParseNode } from "../../src/languages/python/syntax.ts";

/** Facts that know the repo's method names, call every declaration outside the repo, and record every other question asked. */
function recordingFacts(methodNames: string[]): { facts: PythonFacts; asked: string[] } {
  const asked: string[] = [];
  const known: Record<string, unknown> = {
    methodNamesOfRepo: () => new Set(methodNames),
    inRepo: () => false,
  };
  const facts = new Proxy(
    {},
    {
      get: (_, key: string) => {
        if (key in known) return known[key];
        asked.push(key);
        // Any other question answers nothing, which stops the rule there.
        return () => null;
      },
    },
  ) as PythonFacts;
  return { facts, asked };
}

/** A call `recv.<member>()` whose one declaration pyright gives lies outside the repo. */
function outsideCall(member: string): NamedCall {
  const receiver = { nodeType: NODE.Name, start: 0, length: 4, d: { value: "recv" } } as ParseNode;
  const name = { nodeType: NODE.Name, start: 5, length: member.length, d: { value: member } } as ParseNode;
  const callee = { nodeType: NODE.MemberAccess, start: 0, length: 5 + member.length, d: { leftExpr: receiver, member: name } } as ParseNode;
  const decl = { uri: "file:///stdlib/threading.pyi", range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } };
  return { kind: "named", file: "pkg/app.py", uri: "file:///repo/pkg/app.py", name, callee, decls: [decl], site: null } as unknown as NamedCall;
}

const ctxOf = (facts: PythonFacts) => ({ facts, input: { nodes: [] } }) as unknown as RuleContext;

describe("the outside-override rule skips a method name no repo class defines", () => {
  test("a call of a method no class of the repo defines asks pyright nothing and has no candidate", () => {
    const { facts, asked } = recordingFacts(["run"]);
    expect(overrideRule.candidates(outsideCall("join"), EXTERNAL, ctxOf(facts), [])).toEqual([]);
    expect(asked).toEqual([]);
  });

  test("a call of a method some class of the repo defines goes on to ask pyright", () => {
    const { facts, asked } = recordingFacts(["run"]);
    expect(overrideRule.candidates(outsideCall("run"), EXTERNAL, ctxOf(facts), [])).toEqual([]);
    expect(asked.length).toBeGreaterThan(0);
  });

  test("a repo with no method at all asks nothing for any call", () => {
    const { facts, asked } = recordingFacts([]);
    expect(overrideRule.candidates(outsideCall("run"), EXTERNAL, ctxOf(facts), [])).toEqual([]);
    expect(asked).toEqual([]);
  });
});
