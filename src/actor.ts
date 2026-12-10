// Who wrote a row the graph keeps (an area, a concept, a named database, a lookup that missed):
// a person, an agent named by its role and the host it ran on, or the program itself, named by the
// part of it that wrote. Each is stored as its JSON in the row's actor columns.

export type Actor = { kind: "human" } | { kind: "agent"; role: string; host: string; session?: string } | { kind: "program"; source: string; remote?: string | null };
