/** Test-only projection for ordinary node can (Refs #176).
 * Canonicalise only the outer missing_required array. Preserve exact strings,
 * including OR/XOR wording, and retain every occurrence. Never reorder output.
 */
export function canForParity<T>(result: T): T {
  if (Array.isArray(result)) return result.map((row) => canForParity(row)) as T;
  if (result === null || typeof result !== "object" || !("missing_required" in result)) return result;
  const missing = result.missing_required;
  if (!Array.isArray(missing) || !missing.every((item) => typeof item === "string")) return result;
  return { ...result, missing_required: [...missing].sort() };
}
