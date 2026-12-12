// Each tool's input is described once, as the JSON Schema the server publishes, and checked here
// against that same schema, so the published shape and the enforced one cannot drift apart
// (ported from tmb 2ac0641, src/engine/tools/input.ts, for the field kinds the read tools use).

/** Schema pattern: text with a non-space character. */
export const NOT_BLANK = "\\S";

type TextSchema = { type: "string"; description: string; pattern?: string; enum?: readonly string[] };

export type FieldSchema =
  | TextSchema
  | { type: "integer"; description: string; minimum: number; maximum: number }
  | { type: "boolean"; description: string }
  | { type: "array"; description: string; items: Omit<TextSchema, "description"> };

export type InputSchema = {
  type: "object";
  properties: Record<string, FieldSchema>;
  required: readonly string[];
  additionalProperties: false;
};

/** Input a tool cannot take: says what was wrong and the value given. */
export class InputError extends Error {}

function describeText(field: Omit<TextSchema, "description">): string {
  if (field.enum !== undefined) return `one of ${field.enum.join(", ")}`;
  if (field.pattern === NOT_BLANK) return "text that is not blank";
  if (field.pattern !== undefined) return `text matching /${field.pattern}/`;
  return "text";
}

function describeField(name: string, field: FieldSchema): string {
  if (field.type === "integer") return `${name} must be an integer from ${field.minimum} to ${field.maximum}`;
  if (field.type === "boolean") return `${name} must be true or false`;
  if (field.type === "array") return `${name} must be a list, each item ${describeText(field.items)}`;
  return `${name} must be ${describeText(field)}`;
}

function textMatches(field: Omit<TextSchema, "description">, value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (field.enum !== undefined && !field.enum.includes(value)) return false;
  return field.pattern === undefined || new RegExp(field.pattern, "u").test(value);
}

function fieldValue(name: string, field: FieldSchema, value: unknown): unknown {
  const refuse = () => new InputError(`${describeField(name, field)}, got ${JSON.stringify(value)}`);
  if (field.type === "integer") {
    if (typeof value !== "number" || !Number.isInteger(value) || value < field.minimum || value > field.maximum) throw refuse();
    return value;
  }
  if (field.type === "boolean") {
    if (typeof value !== "boolean") throw refuse();
    return value;
  }
  if (field.type === "array") {
    if (!Array.isArray(value) || !value.every((item) => textMatches(field.items, item))) throw refuse();
    return value;
  }
  if (!textMatches(field, value)) throw refuse();
  return value;
}

/** Checks `input` against `schema` and returns it; throws an InputError naming what is allowed and what was given. */
export function validateInput<T>(tool: string, schema: InputSchema, input: unknown): T {
  const fields = Object.keys(schema.properties);
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new InputError(`${tool} takes an object with ${fields.join(", ")}, got ${JSON.stringify(input)}`);
  }
  const given = input as Record<string, unknown>;
  const unknownFields = Object.keys(given).filter((key) => !Object.hasOwn(schema.properties, key));
  if (unknownFields.length > 0) {
    throw new InputError(`${tool} does not take ${unknownFields.join(", ")}; allowed: ${fields.length === 0 ? "no fields" : fields.join(", ")}`);
  }
  const missing = schema.required.filter((key) => given[key] === undefined);
  if (missing.length > 0) throw new InputError(`${tool} needs ${missing.join(", ")}`);
  const checked: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(given)) {
    if (value !== undefined) checked[name] = fieldValue(name, schema.properties[name]!, value);
  }
  return checked as T;
}
