import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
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

test("un worktree enlazado usa el registro de su checkout principal", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "router-worktree-")));
  try {
    const dir = join(home, ".config/t3-router");
    const root = join(home, "demo");
    const tree = join(home, "trees/demo-1");
    await mkdir(join(dir, "projects"), { recursive: true });
    await mkdir(join(root, "child"), { recursive: true });
    await mkdir(join(root, ".claude"));
    const { project, runtimeMode, ...defaults } = await readJson(example, configSchema, "ejemplo");
    await writeFile(join(dir, "config.json"), JSON.stringify({ defaults }));
    // Sin variables GIT_*: dentro de un hook apuntarían al repositorio real.
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
      HOME: home, GIT_CONFIG_NOSYSTEM: "1",
    };
    function git(cwd: string, ...args: string[]) {
      const identity = ["-c", "user.name=demo", "-c", "user.email=demo@example.com"];
      expect(spawnSync("git", [...identity, ...args], { cwd, env, encoding: "utf8" }).status).toBe(0);
    }
    function cli(cwd: string, ...args: string[]) {
      return spawnSync(process.execPath, [join(repo, "src/cli.ts"), ...args], { cwd, env, encoding: "utf8" });
    }
    const show = (cwd: string) => cli(cwd, "config", "show");
    await writeFile(join(root, "child/nota.md"), "demo\n");
    git(root, "init", "-q");
    git(root, "add", ".");
    git(root, "commit", "-qm", "demo");
    git(root, "worktree", "add", "-q", tree);
    const file = join(dir, "projects/demo.json");
    const entry = { root, project: "demo", enabled: true, runtimeMode: "approval-required" };
    const register = (extra: object = {}) => writeFile(file, JSON.stringify({ ...entry, ...extra }));

    await register();
    expect(show(tree).stderr).toBe("");
    expect(show(tree).stdout).toBe(show(root).stdout);
    expect(show(join(tree, "child")).status).toBe(2);
    await register({ children: true });
    expect(show(join(tree, "child")).stdout).toBe(show(join(root, "child")).stdout);

    // La configuración local y el anexo son los del checkout principal.
    await writeFile(join(root, "t3-router.config.json"), JSON.stringify({ policyVersion: "local" }));
    await writeFile(join(root, ".claude/t3-router.md"), "Anexo del principal\n");
    expect(JSON.parse(show(tree).stdout)).toMatchObject({ project: "demo", policyVersion: "local" });
    expect(JSON.parse(cli(tree, "extensions").stdout)).toEqual({
      extensions: [{ scope: "project", name: "t3-router.md", text: "Anexo del principal" }],
    });

    // Rutas relativas, como con `worktree.useRelativePaths`.
    const dotGit = join(tree, ".git");
    const original = await readFile(dotGit, "utf8");
    const admin = original.slice("gitdir: ".length).trim();
    await writeFile(dotGit, `gitdir: ${relative(tree, admin)}\n`);
    await writeFile(join(admin, "gitdir"), `${relative(admin, dotGit)}\n`);
    expect(show(tree).status).toBe(0);

    // Un `.git` copiado o que apunta al repositorio principal no hereda sus permisos.
    for (const content of [original, `gitdir: ${join(root, ".git")}\n`]) {
      const fake = await mkdtemp(join(home, "fake-"));
      await writeFile(join(fake, ".git"), content);
      expect(show(fake).status).toBe(2);
    }

    // Una configuración propia del worktree conserva el comportamiento anterior.
    const own = join(tree, "t3-router.config.json");
    await writeFile(own, JSON.stringify({ policyVersion: "propia" }));
    expect(show(tree).status).toBe(2);
    expect(show(join(tree, "child")).status).toBe(2);
    await rm(own);

    // El registro propio del worktree manda también en sus subdirectorios.
    const registered = join(dir, "projects/tree.json");
    for (const enabled of [true, false]) {
      await writeFile(registered, JSON.stringify({ ...entry, root: tree, project: "tree", enabled }));
      expect(show(join(tree, "child")).status).toBe(2);
    }
    await rm(registered);

    // Un `gitdir` enlazado a otro archivo no permite ver su contenido en un error.
    const secret = join(home, "secreto.txt");
    await writeFile(secret, `valor-ficticio-${"x".repeat(2000)}`);
    const trap = await mkdtemp(join(home, "trap-"));
    const trapAdmin = join(trap, "r/.git/worktrees/a");
    await mkdir(trapAdmin, { recursive: true });
    await writeFile(join(trap, ".git"), "gitdir: r/.git/worktrees/a\n");
    await symlink(secret, join(trapAdmin, "gitdir"));
    for (const linked of [true, false]) {
      if (!linked) {
        await rm(join(trapAdmin, "gitdir"));
        await writeFile(join(trapAdmin, "gitdir"), await readFile(secret, "utf8"));
      }
      const leak = show(trap);
      expect(leak.stderr).not.toContain("valor-ficticio");
      expect(leak.status).toBe(2);
    }

    await register({ enabled: false });
    expect(show(tree).status).toBe(2);
    await rm(file);
    expect(show(tree).status).toBe(2);
    const full = { project, runtimeMode, ...defaults };
    await writeFile(join(root, "t3-router.config.json"), JSON.stringify(full));
    expect(JSON.parse(show(tree).stdout)).toEqual(full);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
