import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  initProfile, readUserBundle, writeUserBundle, installPlugin, removePlugin,
  listPlugins, loadUserPlugins, profileDir, userBundleFile,
  setPluginEnabled, setPluginConfig, buildPmArgs, parsePmTimeoutMs,
} from "../src/plugins";

let home: string;
const demoDir = path.resolve("examples/plugin-demo");
// spawn 真实 pnpm install/remove 的用例在并行负载下会超默认 5s——0.78
// lifecycle 同款抖动，统一放宽到 30s（发布门禁实测满载时 installPlugin >5s）。
const T = 30_000;

beforeAll(() => {
  home = path.join(process.cwd(), "tmp", `plugins-unit-${Date.now()}`);
  fs.mkdirSync(home, { recursive: true });
});

afterAll(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe("插件 profile（spec R14 L3）", () => {
  it("initProfile 创建 profile 包（幂等）", () => {
    initProfile(home);
    initProfile(home);
    const pkg = JSON.parse(fs.readFileSync(path.join(profileDir(home), "package.json"), "utf8"));
    expect(pkg.name).toBe("ygl-user-plugins");
    expect(pkg.private).toBe(true);
  });
  it("install 本地目录（link:）→ bundle 记录 + 名字精确解析", async () => {
    const r = await installPlugin(home, demoDir);
    expect(r.name).toBe("ygl-plugin-demo");
    expect(r.spec.startsWith("link:")).toBe(true);
    const bundle = readUserBundle(home);
    expect(bundle).toEqual([{ name: "ygl-plugin-demo", spec: r.spec }]);
  }, T);
  it("安装不污染仓库 pnpm-lock.yaml（--ignore-workspace）", () => {
    // tmp/ profiles sit inside the repo workspace; without --ignore-workspace
    // pnpm registered them as importers and leaked tmp/plugins-unit-* blocks
    // into the repo lockfile (committed through 0.66.0).
    const lock = fs.readFileSync(path.join(process.cwd(), "pnpm-lock.yaml"), "utf8");
    expect(lock).not.toContain("plugins-unit-");
  });
  it("loadUserPlugins 解析 apply + commands（demo 命令组）", () => {
    const { plugins, issues } = loadUserPlugins(home);
    expect(issues).toEqual([]);
    expect(plugins.length).toBe(1);
    expect(typeof plugins[0].apply).toBe("function");
    expect(Object.keys(plugins[0].commands || {})).toContain("demo");
  });
  it("listPlugins 显示版本与可解析态", () => {
    const rows = listPlugins(home);
    expect(rows.length).toBe(1);
    expect(rows[0].version).toBe("0.1.0");
    expect(rows[0].resolvable).toBe(true);
  });
  it("坏条目进 issues 不炸（逐插件隔离）", () => {
    writeUserBundle(home, [{ name: "ygl-plugin-demo", spec: "link:x" }, { name: "no-such-pkg-zzz", spec: "no-such-pkg-zzz" }]);
    const { plugins, issues } = loadUserPlugins(home);
    expect(plugins.length).toBe(1);
    expect(issues.length).toBe(1);
    expect(issues[0].name).toBe("no-such-pkg-zzz");
    writeUserBundle(home, [{ name: "ygl-plugin-demo", spec: listPlugins(home)[0].spec }]);
  });
  it("removePlugin 卸依赖 + 清 bundle；未装名报错", async () => {
    await removePlugin(home, "ygl-plugin-demo");
    expect(readUserBundle(home)).toEqual([]);
    const deps = JSON.parse(fs.readFileSync(path.join(profileDir(home), "package.json"), "utf8")).dependencies || {};
    expect(deps["ygl-plugin-demo"]).toBeUndefined();
    await expect(removePlugin(home, "nope")).rejects.toThrow(/not in user bundle/);
    expect(fs.existsSync(userBundleFile(home))).toBe(true);
  }, T);
});

describe("用户层 Entry-option 等价能力（0.40，adopt 能力不 adopt loader）", () => {
  it("config 往返：写入 → 读回 → loadUserPlugins 透传", async () => {
    initProfile(home);
    await installPlugin(home, demoDir);
    setPluginConfig(home, "ygl-plugin-demo", { greeting: "hi", limit: 3 });
    expect(readUserBundle(home).find((p) => p.name === "ygl-plugin-demo")?.config).toEqual({ greeting: "hi", limit: 3 });
    const { plugins } = loadUserPlugins(home);
    expect(plugins[0].config).toEqual({ greeting: "hi", limit: 3 });
    // empty object clears the block
    setPluginConfig(home, "ygl-plugin-demo", {});
    expect(readUserBundle(home).find((p) => p.name === "ygl-plugin-demo")?.config).toBeUndefined();
  }, T);
  it("enabled=false：条目留在 bundle 但不再挂载", async () => {
    setPluginEnabled(home, "ygl-plugin-demo", false);
    expect(readUserBundle(home).find((p) => p.name === "ygl-plugin-demo")?.enabled).toBe(false);
    const off = loadUserPlugins(home);
    expect(off.plugins.length).toBe(0);
    expect(off.issues.length).toBe(0);
    // listPlugins still reports it (installed, just not mounted)
    const row = listPlugins(home).find((p) => p.name === "ygl-plugin-demo");
    expect(row?.enabled).toBe(false);
    setPluginEnabled(home, "ygl-plugin-demo", true);
    expect(loadUserPlugins(home).plugins.length).toBe(1);
    expect(listPlugins(home).find((p) => p.name === "ygl-plugin-demo")?.enabled).toBe(true);
  });
  it("未安装名报错（enable/config 同口径）", () => {
    expect(() => setPluginEnabled(home, "nope", false)).toThrow(/not in the user bundle/);
    expect(() => setPluginConfig(home, "nope", {})).toThrow(/not in the user bundle/);
  });
});

describe("#336 plugin PM offline & timeout guards", () => {
  it("buildPmArgs & parsePmTimeoutMs enforce offline/update-notifier flags and timeout bounds", () => {
    const off = buildPmArgs(home, ["add", "link:/tmp/p"], { offline: true });
    expect(off).toContain("--offline");
    expect(off).toContain("--config.update-notifier=false");
    expect(off).toContain("--ignore-workspace");
    const online = buildPmArgs(home, ["add", "some-pkg"], { offline: false });
    expect(online).not.toContain("--offline");
    expect(online).toContain("--config.update-notifier=false");

    expect(parsePmTimeoutMs({})).toBeUndefined();
    expect(parsePmTimeoutMs({ YGL_PLUGIN_PM_TIMEOUT_MS: "" })).toBeUndefined();
    expect(parsePmTimeoutMs({ YGL_PLUGIN_PM_TIMEOUT_MS: "500" })).toBeUndefined();
    expect(parsePmTimeoutMs({ YGL_PLUGIN_PM_TIMEOUT_MS: "abc" })).toBeUndefined();
    expect(parsePmTimeoutMs({ YGL_PLUGIN_PM_TIMEOUT_MS: "45000" })).toBe(45_000);
  });

  it("installPlugin passes --offline for zero-dep local links and omits --offline when dependencies exist", async () => {
    const dir = fs.mkdtempSync(path.join(process.cwd(), "tmp", "plugins-offline-"));
    const prevPm = process.env.YGL_PACKAGE_MANAGER;
    try {
      const argsLog = path.join(dir, "argv.jsonl");
      const isWin = process.platform === "win32";
      const fakePm = path.join(dir, isWin ? "fake-pm.cmd" : "fake-pm.js");
      const worker = path.join(dir, "fake-pm-worker.cjs");
      fs.writeFileSync(
        worker,
        [
          "const fs = require('node:fs');",
          "const path = require('node:path');",
          `const logFile = ${JSON.stringify(argsLog)};`,
          "const argv = process.argv.slice(2);",
          "fs.appendFileSync(logFile, JSON.stringify(argv) + '\\n', 'utf8');",
          "const dirIdx = argv.indexOf('--dir');",
          "const pDir = argv[dirIdx + 1];",
          "const spec = argv[1] || '';",
          "const localDir = spec.startsWith('link:') ? spec.slice(5) : '';",
          "const pkgName = localDir ? JSON.parse(fs.readFileSync(path.join(localDir, 'package.json'), 'utf8')).name : spec;",
          "const profPkg = path.join(pDir, 'package.json');",
          "const doc = JSON.parse(fs.readFileSync(profPkg, 'utf8'));",
          "doc.dependencies = { ...(doc.dependencies || {}), [pkgName]: spec };",
          "fs.writeFileSync(profPkg, JSON.stringify(doc, null, 2) + '\\n', 'utf8');",
        ].join("\n"),
        "utf8"
      );
      if (isWin) {
        fs.writeFileSync(fakePm, `@echo off\r\n"${process.execPath}" "${worker}" %*\r\n`, "utf8");
      } else {
        fs.writeFileSync(fakePm, `#!/bin/sh\nexec "${process.execPath}" "${worker}" "$@"\n`, { mode: 0o755 });
      }
      process.env.YGL_PACKAGE_MANAGER = fakePm;

      const noDepsDir = path.join(dir, "plug-nodeps");
      fs.mkdirSync(noDepsDir, { recursive: true });
      fs.writeFileSync(path.join(noDepsDir, "package.json"), JSON.stringify({ name: "plug-nodeps", version: "0.1.0" }));

      const withDepsDir = path.join(dir, "plug-withdeps");
      fs.mkdirSync(withDepsDir, { recursive: true });
      fs.writeFileSync(path.join(withDepsDir, "package.json"), JSON.stringify({ name: "plug-withdeps", version: "0.1.0", dependencies: { lodash: "^4.0.0" } }));

      const h1 = path.join(dir, "h1");
      await installPlugin(h1, noDepsDir);
      const h2 = path.join(dir, "h2");
      await installPlugin(h2, withDepsDir);

      const calls = fs.readFileSync(argsLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
      expect(calls).toHaveLength(2);
      expect(calls[0]).toContain("--offline");
      expect(calls[0]).toContain("--config.update-notifier=false");
      expect(calls[1]).not.toContain("--offline");
      expect(calls[1]).toContain("--config.update-notifier=false");
      expect(fs.readFileSync(path.join(profileDir(h1), ".npmrc"), "utf8")).toContain("update-notifier=false");
    } finally {
      if (prevPm === undefined) delete process.env.YGL_PACKAGE_MANAGER;
      else process.env.YGL_PACKAGE_MANAGER = prevPm;
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, T);

  it("YGL_PLUGIN_PM_TIMEOUT_MS bounds a hung package manager with a clear timeout error", async () => {
    const dir = fs.mkdtempSync(path.join(process.cwd(), "tmp", "plugins-timeout-"));
    const prevPm = process.env.YGL_PACKAGE_MANAGER;
    const prevTimeout = process.env.YGL_PLUGIN_PM_TIMEOUT_MS;
    try {
      const isWin = process.platform === "win32";
      const hangPm = path.join(dir, isWin ? "hang-pm.cmd" : "hang-pm.sh");
      if (isWin) {
        fs.writeFileSync(hangPm, `@echo off\r\n"${process.execPath}" -e "setTimeout(() => {}, 30000)"\r\n`, "utf8");
      } else {
        fs.writeFileSync(hangPm, `#!/bin/sh\nexec "${process.execPath}" -e "setTimeout(() => {}, 30000)"\n`, { mode: 0o755 });
      }
      const plugDir = path.join(dir, "plug-hang");
      fs.mkdirSync(plugDir, { recursive: true });
      fs.writeFileSync(path.join(plugDir, "package.json"), JSON.stringify({ name: "plug-hang", version: "0.1.0" }));

      process.env.YGL_PACKAGE_MANAGER = hangPm;
      process.env.YGL_PLUGIN_PM_TIMEOUT_MS = "1000";

      const t0 = Date.now();
      await expect(installPlugin(path.join(dir, "h"), plugDir)).rejects.toThrow(/timed out after 1000ms/);
      expect(Date.now() - t0).toBeLessThan(10_000);
    } finally {
      if (prevPm === undefined) delete process.env.YGL_PACKAGE_MANAGER;
      else process.env.YGL_PACKAGE_MANAGER = prevPm;
      if (prevTimeout === undefined) delete process.env.YGL_PLUGIN_PM_TIMEOUT_MS;
      else process.env.YGL_PLUGIN_PM_TIMEOUT_MS = prevTimeout;
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, T);
});
