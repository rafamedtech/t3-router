import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { readJson } from "../src/files.ts";
import { configSchema } from "../src/schema.ts";

const repo = join(import.meta.dirname, "..");

test("extensiones opcionales de usuario seguidas por el anexo del workspace activo", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "router-ext-")));
  try {
    const root = join(home, "demo");
    const child = join(root, "child");
    const dir = join(home, ".config/t3-router");
    const folder = join(dir, "extensions");
    for (const path of [folder, child, join(root, ".claude"), join(dir, "projects")]) {
      await mkdir(path, { recursive: true });
    }
    function run(...args: string[]) {
      return spawnSync(process.execPath, [join(repo, "src/cli.ts"), ...args], {
        cwd: child, env: { ...process.env, HOME: home }, encoding: "utf8",
      });
    }
    const manifest = (extensions: string[]) => writeFile(join(dir, "extensions.json"), JSON.stringify({ extensions }));
    expect(run("extensions").status).toBe(2);
    const { project, runtimeMode, ...defaults } = await readJson(join(repo, "t3-router.config.example.json"), configSchema, "demo");
    await writeFile(join(dir, "config.json"), JSON.stringify({ defaults }));
    await writeFile(join(dir, "projects/demo.json"), JSON.stringify({ project, root, enabled: true, children: true, runtimeMode }));
    expect(JSON.parse(run("extensions").stdout)).toEqual({ extensions: [] });
    const baseline = run("config", "show").stdout;
    await writeFile(join(folder, "a.md"), "Texto de usuario");
    await writeFile(join(folder, "b.md"), "Primero");
    await writeFile(join(root, ".claude/t3-router.md"), "Texto del proyecto");
    await manifest(["b.md", "~/.config/t3-router/extensions/a.md"]);
    expect(JSON.parse(run("extensions").stdout).extensions).toEqual([
      { scope: "user", name: "b.md", text: "Primero" },
      { scope: "user", name: "a.md", text: "Texto de usuario" },
      { scope: "project", name: "t3-router.md", text: "Texto del proyecto" },
    ]);
    expect(run("config", "show").stdout).toBe(baseline);
    await symlink(join(folder, "a.md"), join(folder, "link.md"));
    await writeFile(join(folder, "empty.md"), " ");
    await writeFile(join(folder, "large.md"), "x".repeat(65537));
    for (const paths of [["missing.md"], ["../a.md"], ["link.md"], ["a.md", "a.md"], ["empty.md"], ["large.md"]]) {
      await manifest(paths);
      expect(run("extensions")).toMatchObject({ status: 2, stdout: "" });
    }
    await manifest([]);
    await writeFile(join(child, "t3-router.config.json"), JSON.stringify({ extensions: ["a.md"] }));
    expect(run("extensions").status).toBe(2);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
