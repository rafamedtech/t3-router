import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { HELP, run } from "../src/run.ts";

const root = join(import.meta.dirname, "..");
const exampleConfig = join(root, "t3-router.config.example.json");
const fixture = (name: string) => join(root, "fixtures", `${name}.json`);

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "t3-router-"));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

async function cli(...argv: string[]) {
  let stdout = "";
  let stderr = "";
  const code = await run(argv, { stdout: (text) => (stdout += text), stderr: (text) => (stderr += text) });
  return { code, stdout, stderr };
}

async function json(name: string, value: unknown) {
  const path = join(dir, name);
  await writeFile(path, JSON.stringify(value));
  return path;
}

test("--help documenta el modo dry-run", async () => {
  expect(await cli("--help")).toEqual({ code: 0, stdout: HELP, stderr: "" });
});

test.each([
  ["demo-bugfix", 0, "codex-rapido"],
  ["demo-migracion", 0, "claude-general"],
  ["demo-ambigua", 3, undefined],
])("dry-run de %s", async (name, code, routeId) => {
  const result = await cli("--dry-run", "--config", exampleConfig, "--fixture", fixture(name));
  expect(result.code).toBe(code);
  const output = JSON.parse(result.stdout);
  expect(output).toMatchObject({ mode: "dry-run", dispatched: false, policyVersion: "0.3.0-sample" });
  expect(output.route?.id).toBe(routeId);
});

test("sin comando no hace nada", async () => {
  const result = await cli("--fixture", fixture("demo-bugfix"), "--config", exampleConfig);
  expect(result).toMatchObject({ code: 2, stdout: "" });
});

test("rechaza opciones desconocidas y archivos ausentes", async () => {
  expect((await cli("--dispatch")).code).toBe(2);
  const missing = await cli("--dry-run", "--fixture", fixture("demo-bugfix"), "--config", join(dir, "no.json"));
  expect(missing.code).toBe(2);
  expect(missing.stderr).toContain("ENOENT");
});

test("rechaza una configuración que apunta a rutas inexistentes", async () => {
  const config = JSON.parse(await readFile(exampleConfig, "utf8"));
  const path = await json("config.json", { ...config, defaultRoute: "fantasma" });
  const result = await cli("--dry-run", "--config", path, "--fixture", fixture("demo-bugfix"));
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("ruta inexistente: fantasma");
});

test("rechaza fichas con campos fuera del contrato mínimo", async () => {
  const task = JSON.parse(await readFile(fixture("demo-bugfix"), "utf8"));
  const path = await json("task.json", { ...task, cliente: "dato privado" });
  const result = await cli("--dry-run", "--config", exampleConfig, "--fixture", path);
  expect(result.code).toBe(2);
  expect(result.stderr).not.toContain("dato privado");
});

test.each(["thread", "delegate", "native"])("el dry-run en modo %s funciona sin permiso para escribir ni crear procesos", (mode) => {
  const result = spawnSync(
    process.execPath,
    ["--permission", `--allow-fs-read=${root}`, join(root, "src/cli.ts"), "--dry-run", "--config", exampleConfig, "--fixture", fixture("demo-bugfix"), "--mode", mode],
    { encoding: "utf8" },
  );
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ dispatched: false, execution: { mode } });
});

test.each([
  {},
  { route: "claude-general", tier: "advanced" },
  { tier: "standard" },
  { tier: "desconocido" },
])("rechaza destinos de regla ausentes, ambiguos o sin rutas %j", async (target) => {
  const config = JSON.parse(await readFile(exampleConfig, "utf8"));
  const rules = [{ id: "riesgo", when: { risk: ["medium"] }, ...target, reason: "Riesgo medio." }];
  const path = await json("invalid-rule.json", { ...config, rules });
  expect(await cli("--dry-run", "--config", path, "--fixture", fixture("demo-bugfix"))).toMatchObject({
    code: 2, stdout: "",
  });
});

test("--quota se rechaza fuera de decide y request, sin leer el archivo", async () => {
  const missing = join(dir, "cuotas-ausentes.json");
  for (const command of [
    ["--dry-run", "--config", exampleConfig, "--fixture", fixture("demo-bugfix")],
    ["verify"], ["outcome"], ["projects"], ["init", dir],
  ]) {
    const result = await cli(...command, "--quota", missing);
    expect(result).toMatchObject({ code: 2, stdout: "" });
    expect(result.stderr).toBe("--quota solo se admite en decide y request.\n");
  }
});

test("el dry-run con quotaTieBreak conserva el orden del catálogo", async () => {
  const config = JSON.parse(await readFile(exampleConfig, "utf8"));
  const [advanced, economy] = config.routes;
  const routes = [advanced, economy, { ...economy, id: "otra" }];
  const rules = config.rules.map((rule: object) => ({ ...rule, quotaTieBreak: true }));
  const dryRun = async (value: object) =>
    cli("--dry-run", "--config", await json("tie-break.json", value), "--fixture", fixture("demo-bugfix"));
  const plain = await dryRun({ ...config, routes });
  expect(plain.code).toBe(0);
  expect(await dryRun({ ...config, routes, rules })).toEqual(plain);
});
