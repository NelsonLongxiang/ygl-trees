import type { SchemaDocument } from "./contract";

/** Validation of the finite schema subset used by the public read contract. */
export function matchesSchema(document: SchemaDocument, value: unknown): boolean {
  const check = (schema: Record<string, any>, input: unknown): boolean => {
    if (schema.$ref) {
      const target = (document.$defs as Record<string, Record<string, any>> | undefined)?.[schema.$ref.slice("#/$defs/".length)];
      if (!target || !check(target, input)) return false;
    }
    if (schema.anyOf && !schema.anyOf.some((branch: Record<string, any>) => check(branch, input))) return false;
    if (schema.enum && !schema.enum.includes(input)) return false;
    if (schema.type === "string") {
      return typeof input === "string" && (schema.minLength === undefined || input.length >= schema.minLength)
        && (!schema.pattern || new RegExp(schema.pattern).test(input));
    }
    if (schema.type === "integer") return Number.isInteger(input) && (schema.minimum === undefined || Number(input) >= schema.minimum);
    if (schema.type === "array") return Array.isArray(input) && input.every((item) => check(schema.items, item));
    if (schema.type === "object" || schema.required) {
      if (input === null || typeof input !== "object" || Array.isArray(input)) return false;
      const row = input as Record<string, unknown>;
      const properties = schema.properties ?? {};
      if ((schema.required ?? []).some((key: string) => !Object.hasOwn(row, key))) return false;
      for (const key of Object.keys(row)) {
        if (Object.hasOwn(properties, key)) {
          if (!check(properties[key], row[key])) return false;
        } else if (schema.additionalProperties === false) return false;
      }
    }
    return true;
  };
  return check(document, value);
}
