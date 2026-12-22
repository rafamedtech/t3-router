import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { readJson } from "../src/files.ts";
import { configSchema } from "../src/schema.ts";

const repo = join(import.meta.dirname, "..");
const example = join(repo, "t3-router.config.example.json");

test("instalación aislada, herencia explícita, prioridades y proyectos anidados", async () => {
  const home = await mkdtemp(join(tmpdir(), "router-home-"));
  try {
    const dir = join(home, ".config/t3-router");
    const root = join(home, "demo");
    const child = join(root, "child");
    await mkdir(dir, { recursive: true });
    await mkdir(child, { recursive: true });
    const { project, runtimeMode, ...policy } = await readJson(example, configSchema, "ejemplo");
    const defaults = { ...policy, executionMode: "delegate" };
    const global = join(dir, "config.json");
    await writeFile(global, JSON.stringify({ defaults, profiles: { dev: { policyVersion: "dev" } } }));
    function cli(cwd: string, ...args: string[]) {
      return spawnSync(process.execPath, [join(repo, "src/cli.ts"), ...args], {
        cwd, env: { ...process.env, HOME: home }, encoding: "utf8",
      });
    }
    const show = (cwd = root) => cli(cwd, "config", "show");
    expect(show().status).toBe(2);
    expect(cli(root, "--dry-run", "init", root).status).toBe(2);
    expect(cli(root, "init", root).status).toBe(0);
    expect(cli(root, "init", root).status).toBe(2);
    expect(JSON.parse(show().stdout)).toMatchObject({ executionMode: "delegate", runtimeMode: "approval-required" });
    expect(show(child).status).toBe(2);
    const path = join(dir, "projects/demo.json");
    const entry = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, JSON.stringify({ ...entry, children: true, profile: "dev" }));
    expect(JSON.parse(show(child).stdout)).toMatchObject({ policyVersion: "dev", executionMode: "delegate" });
    const local = join(root, "t3-router.config.json");
    await writeFile(local, JSON.stringify({ policyVersion: "local" }));
    expect(JSON.parse(show().stdout)).toMatchObject({ policyVersion: "local", executionMode: "delegate" });
    await writeFile(path, JSON.stringify({ ...entry, profile: "missing" }));
    expect(show().status).toBe(2);
    await writeFile(path, JSON.stringify({ ...entry, enabled: false }));
    expect(show().status).toBe(2);
    await writeFile(local, JSON.stringify({ project, runtimeMode, ...policy }));
    expect(JSON.parse(show().stdout)).toEqual({ project, runtimeMode, ...policy });
    expect(cli(root, "init", child, "--dry-run").status).toBe(2);
    expect(cli(root, "projects").status).toBe(0);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("migrar conserva la decisión y la reserva entre configuraciones", async () => {
  const home = await mkdtemp(join(tmpdir(), "router-migrate-"));
  try {
    const dir = join(home, ".config/t3-router");
    const root = join(home, "workspace");
    await mkdir(dir, { recursive: true });
    await mkdir(root);
    const original = await readJson(example, configSchema, "ejemplo");
    const { project, runtimeMode, ...defaults } = original;
    await writeFile(join(dir, "config.json"), JSON.stringify({
      defaults: { ...defaults, policyVersion: "other", executionMode: "delegate" },
    }));
    const file = join(root, "t3-router.config.json");
    await writeFile(file, JSON.stringify(original));
    function cli(...args: string[]) {
      return spawnSync(process.execPath, [join(repo, "src/cli.ts"), ...args], {
        cwd: root, env: { ...process.env, HOME: home }, encoding: "utf8",
      });
    }
    const args = ["--task", join(repo, "fixtures/demo-bugfix.json"), "--plan", join(repo, "fixtures/plan.md"),
      "--inventory", join(repo, "fixtures/inventory.json")];
    const decision = cli("decide", ...args);
    expect(decision.status).toBe(0);
    const flags = ["--confirm", JSON.parse(decision.stdout).requestId, "--log", join(home, "log.jsonl")];
    expect(cli("request", ...args, ...flags).status).toBe(0);
    expect(cli("init", root).status).toBe(0);
    await rm(file);
    expect(JSON.parse(cli("config", "show").stdout)).toEqual(original);
    expect(cli("decide", ...args).stdout).toBe(decision.stdout);
    const blocked = cli("request", ...args, ...flags);
    expect(blocked.status).toBe(3);
    expect(JSON.parse(blocked.stdout).previousDispatches).toHaveLength(1);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
