// Fixed values the tests share, kept in one place so no test spells its own copy.

/** The author of every commit a test makes. */
export const TEST_AUTHOR = { name: "t", email: "t@example.com" } as const;

/** The layer `code-graph index` builds in a repo's main checkout. */
export const MAIN_LAYER = "checkout:main";
