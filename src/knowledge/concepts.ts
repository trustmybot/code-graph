// Concepts: flows and rules written by agents, each anchored to the files and symbols that
// carry it out. They are the one part of the graph not derived from git, so a rebuild keeps
// them and re-checks each: one whose code is gone is marked broken, never dropped. A concept
// may name its design page, a doc of the repo, re-checked with its anchors.
import type { Database } from "bun:sqlite";
import { newId } from "../id.ts";
import type { Actor } from "../actor.ts";
import { BASE_LAYER } from "../database/index.ts";
import { commitReader, listTree } from "../git-source.ts";
import { anchorsOf } from "./markdown-headings.ts";

export const CONCEPT_KINDS = ["flow", "rule"] as const;
export type ConceptKind = (typeof CONCEPT_KINDS)[number];

/** A file, or a symbol in it, written `path` or `path#QualifiedName`. */
export type Anchor = { path: string; qualifiedName: string };

/** A doc of the repo, written `path` or `path#heading`, the heading as GitHub links to it. */
type DesignPage = { path: string; heading: string };

/** The base branch's commit a concept is checked at, and the repo it is read from. */
type CheckedAt = { repoDir: string; commit: string };

export type Concept = {
  id: string;
  name: string;
  kind: ConceptKind;
  body: string;
  /** The design page it carries out, as `path` or `path#heading`; null when it names none. */
  designPage: string | null;
  status: "verified" | "broken";
  statusReason: string | null;
  checkedSha: string | null;
  anchors: (Anchor & { present: boolean })[];
  updatedAt: string;
};

export function parseAnchor(text: string): Anchor {
  const hash = text.indexOf("#");
  const path = (hash < 0 ? text : text.slice(0, hash)).trim().replace(/^\.\//, "");
  return { path, qualifiedName: hash < 0 ? "" : text.slice(hash + 1).trim() };
}

export const anchorText = (anchor: Anchor): string => (anchor.qualifiedName ? `${anchor.path}#${anchor.qualifiedName}` : anchor.path);

function parseDesignPage(text: string): DesignPage {
  const anchor = parseAnchor(text);
  return { path: anchor.path, heading: anchor.qualifiedName.toLowerCase() };
}

const designPageText = (page: DesignPage): string => (page.heading ? `${page.path}#${page.heading}` : page.path);

/** A reader of the repo's files at the commit, straight from git; the tree is listed only when a first file is asked for. */
function readerAt(at: CheckedAt): (path: string) => string | undefined {
  let read: ((path: string) => string | undefined) | undefined;
  return (path) => (read ??= commitReader(at.repoDir, listTree(at.repoDir, at.commit)))(path);
}

/** What of the design page is not in the commit, said for the reader; null when the file and its heading are there. */
function designPageGone(read: (path: string) => string | undefined, page: DesignPage): string | null {
  const text = read(page.path);
  if (text === undefined) return `no file ${page.path}`;
  if (page.heading !== "" && !anchorsOf(text).has(page.heading)) return `no heading #${page.heading} in ${page.path}`;
  return null;
}

/** Whether the anchor's file, and its symbol when it names one, is in the layer. */
export function anchorPresent(db: Database, anchor: Anchor, layer = BASE_LAYER): boolean {
  if (anchor.qualifiedName === "") return db.query("SELECT 1 FROM files WHERE layer = ? AND path = ?").get(layer, anchor.path) !== null;
  return db.query("SELECT 1 FROM symbols WHERE layer = ? AND path = ? AND qualified_name = ?").get(layer, anchor.path, anchor.qualifiedName) !== null;
}

type ConceptRow = {
  id: string;
  name: string;
  kind: ConceptKind;
  body: string;
  status: "verified" | "broken";
  status_reason: string | null;
  checked_sha: string | null;
  design_page: string | null;
  updated_at: string;
};

function load(db: Database, row: ConceptRow): Concept {
  const anchors = db
    .query("SELECT path, qualified_name, present FROM concept_anchors WHERE concept_id = ? ORDER BY ordinal")
    .all(row.id) as { path: string; qualified_name: string; present: number }[];
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    body: row.body,
    designPage: row.design_page,
    status: row.status,
    statusReason: row.status_reason,
    checkedSha: row.checked_sha,
    anchors: anchors.map((a) => ({ path: a.path, qualifiedName: a.qualified_name, present: a.present === 1 })),
    updatedAt: row.updated_at,
  };
}

/**
 * Writes a concept, replacing the one of the same name. Every anchor must be in the current
 * base graph, and its design page, when it names one, in the base branch's commit: a concept is
 * anchored only on proof. Returns the concept, or the anchors not found and what of the page is not.
 */
export function upsertConcept(
  db: Database,
  actor: Actor,
  input: { name: string; kind: ConceptKind; body: string; anchors: Anchor[]; designPage?: string },
  at: CheckedAt,
): { concept: Concept | null; missing: string[]; pageGone: string | null } {
  const missing = input.anchors.filter((anchor) => !anchorPresent(db, anchor)).map(anchorText);
  const designPage = input.designPage === undefined ? undefined : parseDesignPage(input.designPage);
  const pageGone = designPage === undefined ? null : designPageGone(readerAt(at), designPage);
  if (missing.length > 0 || pageGone !== null) return { concept: null, missing, pageGone };
  const page = designPage === undefined ? null : designPageText(designPage);
  const commit = at.commit;
  const now = new Date().toISOString();
  const who = JSON.stringify(actor);
  const id = db.transaction(() => {
    const existing = db.query("SELECT id FROM concepts WHERE name = ?").get(input.name) as { id: string } | null;
    const conceptId = existing?.id ?? newId();
    if (existing) {
      db.run("UPDATE concepts SET kind = ?, body = ?, design_page = ?, status = 'verified', status_reason = NULL, checked_at = ?, checked_sha = ?, updated_by = ?, updated_at = ? WHERE id = ?", [
        input.kind,
        input.body,
        page,
        now,
        commit,
        who,
        now,
        conceptId,
      ]);
      db.run("DELETE FROM concept_anchors WHERE concept_id = ?", [conceptId]);
    } else {
      db.run(
        "INSERT INTO concepts (id, name, kind, body, design_page, status, checked_at, checked_sha, created_by, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'verified', ?, ?, ?, ?, ?, ?)",
        [conceptId, input.name, input.kind, input.body, page, now, commit, who, who, now, now],
      );
    }
    input.anchors.forEach((anchor, ordinal) => {
      db.run("INSERT INTO concept_anchors (concept_id, ordinal, path, qualified_name, present) VALUES (?, ?, ?, ?, 1)", [conceptId, ordinal, anchor.path, anchor.qualifiedName]);
    });
    return conceptId;
  })();
  return { concept: getConcept(db, id), missing: [], pageGone: null };
}

export function getConcept(db: Database, idOrName: string): Concept | null {
  const row = db.query("SELECT * FROM concepts WHERE id = ? OR name = ?").get(idOrName, idOrName) as ConceptRow | null;
  return row === null ? null : load(db, row);
}

/** Every concept, or those whose name or body holds each word of `query`; broken ones first. */
export function listConcepts(db: Database, query?: string): Concept[] {
  const rows = db.query("SELECT * FROM concepts ORDER BY status = 'verified', name").all() as ConceptRow[];
  const words = (query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter((row) => words.every((w) => `${row.name} ${row.body}`.toLowerCase().includes(w))).map((row) => load(db, row));
}

/** Concepts anchored to any of `paths`. */
export function conceptsOn(db: Database, paths: readonly string[]): Concept[] {
  if (paths.length === 0) return [];
  const rows = db
    .query(`SELECT DISTINCT c.* FROM concepts c JOIN concept_anchors a ON a.concept_id = c.id WHERE a.path IN (${paths.map(() => "?").join(", ")}) ORDER BY c.name`)
    .all(...paths) as ConceptRow[];
  return rows.map((row) => load(db, row));
}

/**
 * Re-checks every concept against the base layer at the commit, its anchors in the graph and its
 * design page in the commit's files; called inside the build's transaction.
 */
export function recheckConcepts(db: Database, at: CheckedAt): void {
  const commit = at.commit;
  const read = readerAt(at);
  const now = new Date().toISOString();
  const anchors = db.query("SELECT concept_id, ordinal, path, qualified_name FROM concept_anchors").all() as {
    concept_id: string;
    ordinal: number;
    path: string;
    qualified_name: string;
  }[];
  const gone = new Map<string, string[]>();
  for (const a of anchors) {
    const anchor = { path: a.path, qualifiedName: a.qualified_name };
    const present = anchorPresent(db, anchor);
    db.run("UPDATE concept_anchors SET present = ? WHERE concept_id = ? AND ordinal = ?", [present ? 1 : 0, a.concept_id, a.ordinal]);
    if (!present) gone.set(a.concept_id, [...(gone.get(a.concept_id) ?? []), anchorText(anchor)]);
  }
  const at12 = commit.slice(0, 12);
  for (const { id, design_page } of db.query("SELECT id, design_page FROM concepts").all() as { id: string; design_page: string | null }[]) {
    const missing = gone.get(id);
    const pageGone = design_page === null ? null : designPageGone(read, parseDesignPage(design_page));
    const reasons = [...(missing ? [`gone at ${at12}: ${missing.join(", ")}`] : []), ...(pageGone !== null ? [`design page gone at ${at12}: ${pageGone}`] : [])];
    db.run("UPDATE concepts SET status = ?, status_reason = ?, checked_at = ?, checked_sha = ? WHERE id = ?", [
      reasons.length > 0 ? "broken" : "verified",
      reasons.length > 0 ? reasons.join("; ") : null,
      now,
      commit,
      id,
    ]);
  }
}
