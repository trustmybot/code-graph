// The pytest module (README.md, "The fixture module"): pytest fills a test's parameter with the
// fixture of its name, which the code alone does not say. Its reading, fixtures.ts, gives pyright a
// copy of each test file with its fixture parameters typed, from pytest's discovery settings in its
// config files, and the fixture each parameter is filled from, which the called-fixture rule
// (called-fixture.ts) holds; and each collected test's `parametrize` marks, from which the
// parametrize rule (parametrize.ts) reads what a called parameter may run.
import type { PythonModule } from "../contract.ts";
import { calledFixtureRule } from "./called-fixture.ts";
import { fixtureFacts, PYTEST_CONFIG_FILES } from "./fixtures.ts";
import { parametrizeRule } from "./parametrize.ts";

export const pytestModule: PythonModule = {
  name: "pytest",
  configFiles: PYTEST_CONFIG_FILES,
  contribute: ({ files, facts, configs }) => {
    const { overlays, called, parametrized } = fixtureFacts(files, facts, configs);
    return { overlays, mustEdgeRules: [calledFixtureRule(called)], mayEdgeRules: [parametrizeRule(parametrized)] };
  },
};
