/**
 * `ygl-public/1.0` public contract (#289 slice A / #296, ADR D1/D2/D4).
 *
 * Three things are locked here:
 *   1. the schemas accept the REAL CLI output (golden JSON captured from the
 *      shipped bundle), including empty lists, null-ish defaults and the
 *      optional superseded_by member;
 *   2. the single manifest is the only source: schemas on disk match it, and
 *      `sdk describe` agrees with it byte for byte on ids and digests;
 *   3. the entry is static — `sdk describe` opens no workspace — and refuses
 *      mistyped usage instead of answering with a contract.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describeContract, READ_ACTIONS, READ_ENTRIES, SCHEMAS, schemaFor } from "../src/sdk/contract";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");
const FIXTURES = join(__dirname, "fixtures/sdk-public");
const DIST_SCHEMAS = join(ROOT, "dist/packages/ops/tools/src/sdk/schemas");
const HAS_BIN = spawnSync(process.execPath, [BIN, "--version"], { encoding: "utf8" }).status === 0;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** Minimal JSON Schema 2020-12 validator for the subset the contract uses (no new dependency). */
function validate(schema: any, value: unknown, root: any = schema, path = "$", errors: string[] = []): string[] {
  if (schema.$ref) {
    const name = schema.$ref.replace("#/$defs/", "");
    return validate(root.$defs[name], value, root, path, errors);
  }
  if (schema.anyOf) {
    // anyOf and its sibling keywords are independent assertions (2020-12).
    const ok = (schema.anyOf as any[]).some((branch) => validate(branch, value, root, path, []).length === 0);
    if (!ok) errors.push(`${path}: does not match any allowed variant`);
  }
  if (schema.enum && !schema.enum.some((e: unknown) => JSON.stringify(e) === JSON.stringify(value))) {
    errors.push(`${path}: expected one of ${JSON.stringify(schema.enum)}, got ${JSON.stringify(value)}`);
  }
  const isObject = value !== null && typeof value === "object" && !Array.isArray(value);
  if (schema.type === "object" && !isObject) {
    errors.push(`${path}: expected object`);
    return errors;
  }
  if (isObject && (schema.type === "object" || schema.required || schema.properties || schema.additionalProperties === false)) {
    const rec = value as Record<string, unknown>;
    for (const key of schema.required || []) if (!(key in rec)) errors.push(`${path}: missing required "${key}"`);
    for (const [key, sub] of Object.entries(schema.properties || {}) as Array<[string, any]>) {
      if (key in rec) validate(sub, rec[key], root, `${path}.${key}`, errors);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(rec)) if (!(key in (schema.properties || {}))) errors.push(`${path}: unexpected member "${key}"`);
    }
  } else if (schema.type === "array") {
    if (!Array.isArray(value)) { errors.push(`${path}: expected array`); return errors; }
    value.forEach((item, i) => validate(schema.items, item, root, `${path}[${i}]`, errors));
  } else if (schema.type === "string") {
    if (typeof value !== "string") errors.push(`${path}: expected string`);
    else if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${path}: shorter than minLength`);
    else if (schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push(`${path}: does not match ${schema.pattern}`);
  } else if (schema.type === "integer") {
    if (!Number.isInteger(value)) errors.push(`${path}: expected integer`);
    else if (schema.minimum !== undefined && (value as number) < schema.minimum) errors.push(`${path}: below minimum`);
  }
  return errors;
}

/** Golden file → (action, variant). Variants cover the same action with different shapes. */
const GOLDEN: Array<[string, string]> = [
  ["project.show", "project.show"],
  ["research.source.show", "research.source.show"],
  ["research.source.show", "research.source.show.orphan"],
  ["research.evidence.show", "research.evidence.show"],
  ["research.claim.show", "research.claim.show"],
  ["research.claim.show", "research.claim.show.superseded"],
  ["produce.show", "produce.show"],
  ["task.list", "task.list"],
  ["task.list", "task.list.empty"],
  ["task.list", "task.list.owner-empty"],
  ["rel.list", "rel.list"],
  ["rel.list", "rel.list.empty"],
  ["rel.list", "rel.list.all"],
  ["rel.list", "rel.list.mixed"],
  ["rel.list", "rel.list.mixed-dst"],
];

describe("ygl-public/1.0 contract manifest", () => {
  it("freezes exactly the seven first-slice read actions with closed requests", () => {
    expect(READ_ACTIONS.map((a) => a.id)).toEqual([
      "project.show", "research.source.show", "research.evidence.show", "research.claim.show", "produce.show", "task.list", "rel.list",
    ]);
    expect(SCHEMAS).toHaveLength(14);
    for (const s of SCHEMAS) {
      expect(s.document.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
      expect(s.id).toBe(`https://ygl.dev/schemas/ygl-public/1.0/${s.action}.${s.kind}.schema.json`);
      expect(s.sha256).toBe(sha256(JSON.stringify(s.document)));
      if (s.kind === "request") expect((s.document as any).additionalProperties).toBe(false);
    }
  });

  it("keeps every response open to additive members but never drops a required field", () => {
    for (const s of SCHEMAS.filter((x) => x.kind === "response")) {
      const doc = s.document as any;
      const tops = doc.type === "array" ? [doc.items] : [doc];
      for (const top of tops) {
        const target = top.$ref ? doc.$defs[top.$ref.replace("#/$defs/", "")] : top;
        expect(target.type).toBe("object");
        expect(target.required.length).toBeGreaterThan(0);
        expect(target.additionalProperties).toBeUndefined();
      }
    }
  });

  it("emits each action's own request and response, never the request twice", () => {
    // Regression: a build once wrote the request document under every
    // `.response` file name. The golden files must not be the only guard.
    const strip = (doc: any) => {
      const { $schema, $id, $defs, ...body } = doc;
      return body;
    };
    for (const a of READ_ACTIONS) {
      expect(strip(schemaFor(a.id, "request"))).toEqual(a.request);
      expect(strip(schemaFor(a.id, "response"))).toEqual(a.response);
      expect(strip(schemaFor(a.id, "response"))).not.toEqual(strip(schemaFor(a.id, "request")));
    }
  });

  it("scopes rel.list requests to the four precise native reference types and no project", () => {
    const req: any = schemaFor("rel.list", "request");
    expect(Object.keys(req.properties).sort()).toEqual(["dst", "rel", "src"]);
    // Neither endpoint is individually required, but one of them always is (ADR D2).
    expect(req.properties.src.pattern).toBe("^(source|evidence|claim|artifact):.+$");
    expect(req.properties.dst.pattern).toBe("^(source|evidence|claim|artifact):.+$");
    expect(req.additionalProperties).toBe(false);
  });

  it("reports write and receipt slots as not_supported, never as available", () => {
    const d = describeContract("0.0.0-test") as any;
    const byId = Object.fromEntries(d.actions.map((a: any) => [a.id, a]));
    expect(byId["request.receipt.show"].stability).toBe("not_supported");
    expect(byId["artifact.publish"].stability).toBe("not_supported");
    expect(byId["artifact.publish"].cli).toBeUndefined();
    for (const a of d.actions.filter((x: any) => x.stability === "experimental")) expect(a.entries).toContain("cli");
    expect(d.contract_id).toBe("ygl-public/1.0");
  });

  it("advertises exactly the entries that exist in this package", () => {
    // The typed client exists as of slice B (this change) and is exported from ygl-trees/sdk.
    const d = describeContract("0.0.0-test") as any;
    for (const a of d.actions) {
      expect(Array.isArray(a.entries)).toBe(true);
      for (const e of a.entries) expect(["cli", "client", "managed-plugin"]).toContain(e);
    }
    for (const a of d.actions.filter((x: any) => x.stability === "experimental")) expect(a.entries).toEqual([...READ_ENTRIES]);
    expect(READ_ENTRIES).toEqual(["cli", "client"]); // slice B ships the client in this change
  });
});

describe("ygl-public/1.0 schemas accept the real CLI output", () => {
  for (const [action, fixture] of GOLDEN) {
    it(`${fixture} validates against ${action}.response`, () => {
      const doc = JSON.parse(readFileSync(join(FIXTURES, `${fixture}.json`), "utf8"));
      const errors = validate(schemaFor(action, "response"), doc);
      expect(errors).toEqual([]);
    });
  }

  it("rejects a response that lost a required field or broke a type (the schema has teeth)", () => {
    const doc = JSON.parse(readFileSync(join(FIXTURES, "project.show.json"), "utf8"));
    const schema = schemaFor("project.show", "response");
    expect(validate(schema, { ...doc, project: { ...doc.project, name: undefined } })).not.toEqual([]);
    expect(validate(schema, { ...doc, claims: "none" })).not.toEqual([]);
    const tasks = JSON.parse(readFileSync(join(FIXTURES, "task.list.json"), "utf8"));
    expect(validate(schemaFor("task.list", "response"), [{ ...tasks[0], status: "paused" }])).not.toEqual([]);
  });

  it("rejects unknown request members and a rel ref outside the four native types", () => {
    const rel = schemaFor("rel.list", "request");
    // One endpoint is enough; both are fine.
    expect(validate(rel, { src: "claim:abc" })).toEqual([]);
    expect(validate(rel, { dst: "artifact:a1" })).toEqual([]);
    expect(validate(rel, { src: "claim:abc", dst: "evidence:e1", rel: "supports" })).toEqual([]);
    // An empty request, and one that carries only the relation type, narrow nothing (ADR D2).
    expect(validate(rel, {})).not.toEqual([]);
    expect(validate(rel, { rel: "supports" })).not.toEqual([]);
    expect(validate(rel, { src: "node:tree/key" })).not.toEqual([]);
    expect(validate(rel, { src: "project:alpha" })).not.toEqual([]);
    expect(validate(rel, { src: "claim:" })).not.toEqual([]);
    expect(validate(rel, { src: "claim:abc", extra: true })).not.toEqual([]);
    expect(validate(rel, { src: "claim:abc", dst: "node:n1" })).not.toEqual([]);
    expect(validate(rel, { dst: "claim:abc", rel: null })).not.toEqual([]);
    expect(validate(rel, { project: "alpha" })).not.toEqual([]);
    // A row's other endpoint is whatever the workspace records; the response does not narrow it.
    const res = schemaFor("rel.list", "response");
    for (const endpoint of ["task:t1", "node:n1", "kb:k1", "query:q1", "skill:s1", "skill:my skill", "claim:c1"])
      expect(validate(res, [{ src: "claim:c1", dst: endpoint, rel: "r", src_display: "c", dst_display: "d" }])).toEqual([]);
    expect(validate(res, [{ src: "claim:c1", dst: "no-type-here", rel: "r", src_display: "c", dst_display: "d" }])).not.toEqual([]);
    expect(validate(res, [{ src: "claim:c1", dst: "task:t1", rel: "r", src_display: "c" }])).not.toEqual([]);
    const show = schemaFor("produce.show", "request");
    expect(validate(show, { project: "alpha", artifact_id: "a1" })).toEqual([]);
    expect(validate(show, { project: "alpha" })).not.toEqual([]);
    expect(validate(show, { project: "alpha", artifact_id: "a1", force: true })).not.toEqual([]);
  });
});

describe("single source: dist schemas equal the manifest", () => {
  it("ships one file per schema with the manifest's exact bytes and digest", () => {
    const files = readdirSync(DIST_SCHEMAS).filter((f) => f.endsWith(".schema.json")).sort();
    expect(files).toHaveLength(SCHEMAS.length);
    for (const s of SCHEMAS) {
      const name = `${s.id.slice(s.id.lastIndexOf("/") + 1)}`;
      expect(files).toContain(name);
      expect(readFileSync(join(DIST_SCHEMAS, name), "utf8")).toBe(JSON.stringify(s.document, null, 2) + "\n");
    }
  });

  it("sdk-schemas --check passes on the built tree and fails on a hand edit", () => {
    const ok = spawnSync(process.execPath, [join(ROOT, "scripts/sdk-schemas.mjs"), "--check"], { cwd: ROOT, encoding: "utf8" });
    expect(ok.status, ok.stderr).toBe(0);
    const name = "project.show.request.schema.json";
    const file = join(DIST_SCHEMAS, name);
    const original = readFileSync(file, "utf8");
    try {
      const doc = JSON.parse(original);
      doc.properties.project.minLength = 3; // a loosened contract, hand-edited
      require("node:fs").writeFileSync(file, JSON.stringify(doc, null, 2) + "\n");
      const drift = spawnSync(process.execPath, [join(ROOT, "scripts/sdk-schemas.mjs"), "--check"], { cwd: ROOT, encoding: "utf8" });
      expect(drift.status).toBe(1);
      expect(drift.stderr).toContain(name);
    } finally {
      require("node:fs").writeFileSync(file, original);
    }
    expect(spawnSync(process.execPath, [join(ROOT, "scripts/sdk-schemas.mjs"), "--check"], { cwd: ROOT }).status).toBe(0);
  });
});

describe.skipIf(!HAS_BIN)("sdk describe (shipped bundle)", () => {
  let home: string;
  beforeAll(() => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    home = mkdtempSync(join(ROOT, "tmp/sdk-describe-"));
  });
  afterAll(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  const run = (args: string[]) => {
    const r = spawnSync(process.execPath, [BIN, ...args], {
      encoding: "utf8",
      env: { ...process.env, YGL_HOME: join(home, "never-opened"), YGL_DB_URL: "", YGL_PROJECT: "", YGL_TREE: "", YGL_SESSION: "", YGL_TEST: "1", NO_COLOR: "1" },
    });
    if (r.error) throw r.error;
    return { rc: r.status, stdout: String(r.stdout), stderr: String(r.stderr) };
  };

  it("is static: answers on a home that is never created, with no db and no lock", () => {
    const r = run(["sdk", "describe", "--json"]);
    expect(r.rc, r.stdout + r.stderr).toBe(0);
    const d = JSON.parse(r.stdout);
    expect(d.contract_id).toBe("ygl-public/1.0");
    expect(d.package_version).toBe(JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version);
    expect(d.schemas.map((s: any) => [s.id, s.sha256])).toEqual(SCHEMAS.map((s) => [s.id, s.sha256]));
    expect(existsSync(join(home, "never-opened"))).toBe(false);
  });

  it("lists the same actions, entries and backends as the manifest", () => {
    const d = JSON.parse(run(["sdk", "describe", "--json"]).stdout);
    expect(d.actions.map((a: any) => a.id)).toEqual([...READ_ACTIONS.map((a) => a.id), "request.receipt.show", "artifact.publish", "sdk.describe"]);
    for (const a of READ_ACTIONS) {
      const row = d.actions.find((x: any) => x.id === a.id);
      expect(row).toMatchObject({ stability: "experimental", entries: [...READ_ENTRIES], backends: [...a.backends], cli: [...a.cli], exit_codes: a.exitCodes });
    }
  });

  it("refuses mistyped usage before opening a workspace", () => {
    for (const [args, text] of [
      [["sdk"], /usage: sdk describe/],
      [["sdk", "publish"], /no 'publish' action/],
      [["sdk", "describe", "extra"], /no positional arguments/],
      [["sdk", "describe", "--bogus"], /unknown option --bogus/],
    ] as Array<[string[], RegExp]>) {
      const r = run([...args, "--json"]);
      expect(r.rc, args.join(" ")).toBe(2);
      expect(JSON.parse(r.stdout).error).toMatch(text);
    }
    expect(existsSync(join(home, "never-opened"))).toBe(false);
  });

  it("stays out of MCP's closed allowlist", () => {
    const mcp = readFileSync(join(ROOT, "packages/ops/tools/src/mcp.ts"), "utf8");
    expect(mcp).not.toMatch(/\bdescribe\b[\s\S]{0,80}"sdk"|\bsdk\s*:\s*\(/);
  });
});

describe.skipIf(!HAS_BIN)("ygl-trees/sdk as a TypeScript consumer sees it", () => {
  // The compiler entry itself (plain JS), not the .bin shell shim: it is run
  // with process.execPath, and node cannot execute a shell wrapper.
  const TSC = join(ROOT, "node_modules", "typescript", "bin", "tsc");
  const HAS_TSC = existsSync(TSC);
  let dir = "";

  beforeAll(() => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    dir = mkdtempSync(join(ROOT, "tmp/sdk-types-"));
    // A consumer that resolves `ygl-trees/sdk` through the package `exports`
    // map. Only package.json and the built sdk/ directory are copied; nothing
    // is installed from the network.
    const pkg = join(dir, "node_modules", "ygl-trees");
    const target = join(pkg, "dist", "packages", "ops", "tools", "src", "sdk");
    mkdirSync(target, { recursive: true });
    const built = join(ROOT, "dist", "packages", "ops", "tools", "src", "sdk");
    const copyTree = (from: string, to: string) => {
      mkdirSync(to, { recursive: true });
      for (const name of readdirSync(from)) {
        const source = join(from, name);
        const stat = statSync(source);
        if (stat.isDirectory()) copyTree(source, join(to, name));
        else copyFileSync(source, join(to, name));
      }
    };
    for (const name of readdirSync(built)) {
      const source = join(built, name);
      if (name === "schemas") copyTree(source, join(target, "schemas"));
      else if (name.endsWith(".js") || name.endsWith(".d.ts")) copyFileSync(source, join(target, name));
    }
    const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as any;
    writeFileSync(
      join(pkg, "package.json"),
      JSON.stringify({ name: "ygl-trees", version: manifest.version, type: manifest.type, exports: { "./sdk": manifest.exports["./sdk"] } }, null, 2),
    );
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "sdk-types-consumer", version: "1.0.0", private: true }));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  const compile = (module: string, resolution: string, body: string) => {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "use.ts"), body);
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { target: "ES2022", module, moduleResolution: resolution, strict: true, noEmit: true, esModuleInterop: true, skipLibCheck: false, types: [] }, include: ["src"] }),
    );
    const r = spawnSync(process.execPath, [TSC, "-p", "tsconfig.json"], { cwd: dir, encoding: "utf8" });
    rmSync(join(dir, "src", "use.ts"));
    return { rc: r.status, out: String(r.stdout) + String(r.stderr) };
  };

  const good = [
    'import { describe, schemaFor, READ_ACTIONS, SCHEMAS, type ReadAction } from "ygl-trees/sdk";',
    'export const id: string = describe("0.0.0").contract_id as string;',
    "export const list: readonly ReadAction[] = READ_ACTIONS;",
    'export const req = schemaFor("rel.list", "request");',
    "export const count: number = SCHEMAS.length;",
    'export const typesOnly: Pick<ReadAction, "id"> | null = null;',
    'import { createReadClient, snapshotInstallation, type ReadActionId, type ReadRequests } from "ygl-trees/sdk";',
    "const installation = { reference: 'r', packageVersion: '0.0.0', executable: '/bin/node', entry: '/e.cjs', files: [], loadingConfigSha256: '0'.repeat(64) };",
    "// Creating a client opens nothing; it only records the explicit call scope.",
    "export const client = createReadClient({ installation, cwd: '/', workspace: '/w', backend: 'sqlite', session_id: 's' });",
    "const request: ReadRequests['task.list'] = { project: 'p', status: 'doing' };",
    "export const pending = client.read('task.list' satisfies ReadActionId, request);",
    "export const status: 'available' | 'closed' | 'binding_lost' = client.status();",
    "void snapshotInstallation;",
   "",
  ].join("\n");
  const bad = [
    'import { READ_ACTIONS } from "ygl-trees/sdk";',
    "export const broken: number = READ_ACTIONS;",
    'import type { ReadRequests, ReadActionId } from "ygl-trees/sdk";',
    "// The request is closed: a status outside the enum is a compile error.",
    "export const wrong: ReadRequests['task.list'] = { project: 'p', status: 'paused' };",
    "export const wrongRel: ReadRequests['rel.list'] = {};",
    "export const wrongId: ReadActionId = 'project.delete';",
   "",
  ].join("\n");

  it.skipIf(!HAS_TSC)("compiles for node16, nodenext and bundler consumers, declarations included", () => {
    for (const [module, resolution] of [["Node16", "node16"], ["NodeNext", "nodenext"], ["ESNext", "bundler"]] as const) {
      const r = compile(module, resolution, good);
      expect(r.rc, `${resolution}: ${r.out}`).toBe(0);
    }
  });

  it.skipIf(!HAS_TSC)("the declarations reject a wrong use instead of degrading to any", () => {
    const r = compile("Node16", "node16", bad);
    expect(r.rc).not.toBe(0);
    expect(r.out).toMatch(/is not assignable to type 'number'/);
    expect(r.out).toMatch(/paused/);
    expect(r.out).toMatch(/project\.delete/);
    // Compile the empty relation request alone so other bad declarations cannot hide its acceptance.
    const rel = compile("Node16", "node16", 'import type { ReadRequests } from "ygl-trees/sdk";\nexport const wrongRel: ReadRequests["rel.list"] = {};');
    expect(rel.rc, rel.out).not.toBe(0);
    expect(rel.out).toMatch(/is not assignable to type/);
  });
});
