// The fields of the package's answers renamed to standard terms, for a program written before the
// rename: each answer also carries them under the old names, which nothing serialized shows. They are
// non-enumerable, so no copy or comparison shows them either, but for an area's `placements`: tmb
// copies an area by spread before it reads them, so that one is enumerable and left out of JSON by its toJSON.

type OldNames = Readonly<Record<string, string>>;

const CODE_TYPE = { codeType: "lane" };
const POSSIBLE_CALLS = { possibleCallers: "mayCallers", possibleCallees: "mayCallees" };
const CARD = { ...CODE_TYPE, ...POSSIBLE_CALLS };

/** By export, where in its answer the renamed fields are ("" is the answer itself, and a list stands for each of its items) and the old name of each. */
export const OLD_ANSWER_FIELDS = {
  listAreas: { "": { symbols: "placements" } },
  upsertArea: { area: { symbols: "placements" } },
  find: { "": CODE_TYPE },
  projectMap: { "dirs.files": CODE_TYPE },
  scope: { files: CODE_TYPE, tests: CODE_TYPE },
  symbolCard: { "": CARD, more: POSSIBLE_CALLS },
  lookupSymbol: { cards: CARD, "cards.more": POSSIBLE_CALLS },
  impact: {
    "": {
      possibleCallers: "mayCallers",
      possibleTotal: "mayTotal",
      possibleMore: "mayMore",
      possibleTests: "mayTests",
      possibleTestTotal: "mayTestTotal",
      possibleTestMore: "mayTestMore",
    },
  },
  areaEdges: { "": { fromCodeType: "fromLane", toCodeType: "toLane" } },
} as const satisfies Record<string, Record<string, OldNames>>;

/** The lists of symbols the areas answered hold, under either name: upsertArea tells one passed back from one its caller made. */
const ANSWERED = new WeakSet<object>();

function addPlacements(area: Record<string, unknown>): void {
  const symbols = area.symbols as unknown[];
  const placements = Object.defineProperty([...symbols], "toJSON", {
    value(this: unknown[], key: string) {
      return key === "placements" ? undefined : [...this];
    },
  });
  ANSWERED.add(symbols).add(placements);
  area.placements = placements;
}

/** What upsertArea is given, less the one of `symbols` and `placements` that came along with an area read before, when both are there. */
export function withoutAnswered<T extends { symbols?: object; placements?: object }>(input: T): T {
  if (input?.symbols === undefined || input.placements === undefined) return input;
  if (ANSWERED.has(input.placements)) return { ...input, placements: undefined };
  return ANSWERED.has(input.symbols) ? { ...input, symbols: undefined } : input;
}

function addAt(value: unknown, keys: readonly string[], names: readonly (readonly [string, string])[]): void {
  if (Array.isArray(value)) {
    for (const item of value) addAt(item, keys, names);
    return;
  }
  if (typeof value !== "object" || value === null) return;
  const held = value as Record<string, unknown>;
  const [key, ...rest] = keys;
  if (key !== undefined) return addAt(held[key], rest, names);
  for (const [name, old] of names) {
    if (old === "placements") addPlacements(held);
    else if (name in held) Object.defineProperty(held, old, { value: held[name], enumerable: false, writable: true, configurable: true });
  }
}

/** The answer of the export `name`, each renamed field of it readable under its old name too. */
export function withOldFields<T>(name: keyof typeof OLD_ANSWER_FIELDS, answer: T): T {
  for (const [place, names] of Object.entries(OLD_ANSWER_FIELDS[name])) addAt(answer, place === "" ? [] : place.split("."), Object.entries(names));
  return answer;
}
