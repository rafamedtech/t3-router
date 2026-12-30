import { randomUUID } from "node:crypto";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { run } from "../src/run.ts";
import { configSchema } from "../src/schema.ts";

const root = join(import.meta.dirname, "..");
const fixture = (name: string) => join(root, "fixtures", name);
const readExample = async () => JSON.parse(await readFile(join(root, "t3-router.config.example.json"), "utf8"));

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "t3-router-"));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

async function write(name: string, value: unknown) {
  const path = join(dir, name);
  await writeFile(path, typeof value === "string" ? value : JSON.stringify(value));
  return path;
}

async function cli(...argv: string[]) {
  let stdout = "";
  let stderr = "";
  const code = await run(argv, { stdout: (text) => (stdout += text), stderr: (text) => (stderr += text) });
  return { code, stderr, body: stdout ? JSON.parse(stdout) : null };
}

let inputs: { config: string; task: string; plan: string; inventory: string };
const args = (changes: Partial<typeof inputs> = {}) =>
  Object.entries({ ...inputs, ...changes }).flatMap(([name, path]) => [`--${name}`, path]);

beforeEach(() => {
  inputs = {
    config: join(root, "t3-router.config.example.json"),
    task: fixture("demo-bugfix.json"),
    plan: fixture("plan.md"),
    inventory: fixture("inventory.json"),
  };
});

describe("decide", () => {
  test("propone la ruta con un requestId estable", async () => {
    const first = await cli("decide", ...args());
    expect(first).toMatchObject({ code: 0, body: { status: "proposed", route: { id: "codex-rapido" } } });
    expect(first.body).toMatchObject({
      confidence: "high",
      route: { tier: "economy" },
      alternative: { id: "claude-general", tier: "advanced" },
    });
    expect(first.body.confidenceReason).toContain("cambio-simple");
    expect(first.body.requestId).toMatch(/^t3r-[0-9a-f]{32}$/);
    expect((await cli("decide", ...args())).body.requestId).toBe(first.body.requestId);
  });

  test("exige plan e inventario", async () => {
    expect((await cli("decide", "--task", inputs.task, "--inventory", inputs.inventory)).code).toBe(2);
    expect((await cli("decide", "--task", inputs.task, "--plan", inputs.plan)).code).toBe(2);
    expect((await cli("decide", ...args({ plan: await write("empty.md", " \n") }))).code).toBe(2);
  });

  test("no propone una ruta cuyo modelo no está en el inventario", async () => {
    const inventory = JSON.parse(await readFile(inputs.inventory, "utf8"));
    inventory.providers[0].models = [];
    const partial = await write("partial.json", inventory);
    const { body } = await cli("decide", ...args({ inventory: partial }));
    expect(body.route.id).toBe("claude-general");
    expect(body.reason).toContain("usa un modelo que no está en el inventario: demo-fast");

    const combined = await cli("decide", ...args({ inventory: partial }), "--inventory", inputs.inventory);
    expect(combined.body.route.id).toBe("codex-rapido");
  });

  test("no propone una instancia deshabilitada ni desconocida", async () => {
    const config = await readExample();
    config.routes.push({ ...config.routes[0], id: "kiro", instance: "kiro", model: "default" });
    config.routes.push({ ...config.routes[0], id: "otra", instance: "otra" });
    const path = await write("instances.json", config);
    for (const [route, reason] of [
      ["kiro", "Provider instance is disabled."],
      ["otra", "no está en el inventario: otra"],
    ] as const) {
      const { code, body } = await cli("decide", ...args({ config: path }), "--route", route);
      expect(code).toBe(3);
      expect(body).toMatchObject({ status: "needs-review", route: null, requestId: null });
      expect(body.reason).toContain(reason);
    }
  });
});

describe("request", () => {
  const confirmed = async (...extra: string[]): Promise<string> =>
    (await cli("decide", ...args(), ...extra)).body.requestId;
  /** Registro sin envíos: aún no existe el archivo. `request` lo crea con su reserva. */
  const noLog = () => ["--log", join(dir, randomUUID(), "registro.jsonl")];

  test("«implementa» prepara la ruta mostrada, sin incluir el plan", async () => {
    const id = await confirmed();
    const { code, body } = await cli("request", ...args(), ...noLog(), "--confirm", id);
    expect(code).toBe(0);
    expect(body).toEqual({
      project: "proyecto-de-ejemplo",
      policyVersion: "0.3.0-sample",
      tool: "t3_thread_launch",
      arguments: {
        title: "DEMO-01",
        clientRequestId: id,
        modelSelection: { instanceId: "codex", model: "demo-fast", options: { reasoningEffort: "medium" } },
        runtimeMode: "auto-accept-edits",
      },
      expectedExecutedModels: ["demo-fast"],
    });
  });

  test("«implementa con X» usa X", async () => {
    const id = await confirmed("--route", "claude-general");
    const { code, body } = await cli("request", ...args(), ...noLog(), "--route", "claude-general", "--confirm", id);
    expect(code).toBe(0);
    expect(body.arguments.modelSelection).toEqual({ instanceId: "claudeAgent", model: "demo-advanced" });
  });

  test("sin confirmación no prepara nada", async () => {
    expect(await cli("request", ...args(), ...noLog())).toMatchObject({ code: 2, body: null });
  });

  test("exige el registro de envíos", async () => {
    const id = await confirmed();
    const result = await cli("request", ...args(), "--confirm", id);
    expect(result).toMatchObject({ code: 2, body: null });
    expect(result.stderr).toContain("--log");
  });

  const entry = (requestId: string, threadId: string, status: string, loggedAt: string) => ({
    loggedAt,
    status,
    reason: "-",
    project: "proyecto-de-ejemplo",
    taskId: "DEMO-01",
    requestId,
    threadId,
  });
  const registry = (name: string, lines: (object | string)[]) =>
    write(name, lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n") + "\n");

  test("se detiene y muestra el envío anterior si el requestId ya está en el registro", async () => {
    const id = await confirmed();
    const log = await registry("repetido.jsonl", [
      entry("t3r-otro", "hilo-ajeno", "verified", "2026-12-17T20:00:00.000Z"),
      entry(id, "hilo-1", "unverified", "2026-12-17T22:03:00.000Z"),
      entry(id, "hilo-1", "verified", "2026-12-17T22:04:00.000Z"),
    ]);
    const before = await readFile(log, "utf8");
    const { code, body, stderr } = await cli("request", ...args(), "--log", log, "--confirm", id);
    expect(code).toBe(3);
    expect(stderr).toBe("");
    expect(body).toMatchObject({ status: "needs-review", route: null, requestId: id });
    expect(body).not.toHaveProperty("arguments");
    expect(body.reason).toContain("--attempt 2");
    expect(body.previousDispatches).toEqual([
      { threadId: "hilo-1", status: "unverified", loggedAt: "2026-12-17T22:03:00.000Z" },
      { threadId: "hilo-1", status: "verified", loggedAt: "2026-12-17T22:04:00.000Z" },
    ]);
    expect(await readFile(log, "utf8")).toBe(before);
  });

  test("--attempt 2 da otro requestId y permite un envío nuevo a propósito", async () => {
    const id = await confirmed();
    const log = await registry("intento.jsonl", [entry(id, "hilo-1", "verified", "2026-12-17T22:04:00.000Z")]);
    const second = await confirmed("--attempt", "2");
    expect(second).not.toBe(id);
    const { code, body } = await cli("request", ...args(), "--log", log, "--attempt", "2", "--confirm", second);
    expect(code).toBe(0);
    expect(body.arguments.clientRequestId).toBe(second);
  });

  test("salta y avisa las líneas corruptas del registro sin perder las demás", async () => {
    const id = await confirmed();
    const log = await registry("corrupto.jsonl", [
      "{no es json",
      { requestId: id, dato: "sin threadId" },
      entry(id, "hilo-1", "verified", "2026-12-17T22:04:00.000Z"),
      "",
    ]);
    const { code, body, stderr } = await cli("request", ...args(), "--log", log, "--confirm", id);
    expect(code).toBe(3);
    expect(body.previousDispatches).toEqual([
      { threadId: "hilo-1", status: "verified", loggedAt: "2026-12-17T22:04:00.000Z" },
    ]);
    expect(stderr).toContain("línea 1");
    expect(stderr).toContain("línea 2");
    expect(stderr).not.toContain("línea 4");
    expect(stderr).not.toContain("sin threadId");
  });

  test("sin una entrada con el mismo requestId sigue igual", async () => {
    const id = await confirmed();
    const log = await registry("ajeno.jsonl", [entry("t3r-otro", "hilo-ajeno", "verified", "2026-12-17T20:00:00.000Z")]);
    expect(await cli("request", ...args(), "--log", log, "--confirm", id)).toMatchObject({ code: 0, stderr: "" });
  });

  test("un registro ilegible es un error de entrada", async () => {
    const id = await confirmed();
    const result = await cli("request", ...args(), "--log", dir, "--confirm", id);
    expect(result).toMatchObject({ code: 2, body: null });
    expect(result.stderr).toContain("No se pudo leer el registro");
  });

  async function expectStop(id: string, changes: Partial<typeof inputs>, ...extra: string[]) {
    const { code, body } = await cli("request", ...args(changes), ...noLog(), ...extra, "--confirm", id);
    expect(code).toBe(3);
    expect(body).toMatchObject({ status: "needs-review", route: null, confidence: "low" });
    expect(body).not.toHaveProperty("arguments");
    return body;
  }

  test("se detiene si cambió el plan, la ruta o el intento", async () => {
    const id = await confirmed();
    await expectStop(id, { plan: await write("plan.md", "Otro plan") });
    await expectStop(id, {}, "--route", "claude-general");
    await expectStop(id, {}, "--attempt", "2");
  });

  test("se detiene si la misma ruta ahora apunta a otro modelo, modelo efectivo, opción o permiso", async () => {
    const id = await confirmed();
    const changes = [
      (config: any) => (config.routes[1].model = "demo-standard"),
      (config: any) => (config.routes[1].executedModels = ["demo-fast", "demo-standard"]),
      (config: any) => (config.routes[1].options = { reasoningEffort: "high" }),
      (config: any) => (config.runtimeMode = "full-access"),
    ];
    for (const [index, change] of changes.entries()) {
      const config = await readExample();
      change(config);
      await expectStop(id, { config: await write(`changed-${index}.json`, config) });
    }
  });

  test("si el modelo confirmado ya no está, propone la alternativa sin prepararla", async () => {
    const id = await confirmed();
    const inventory = JSON.parse(await readFile(inputs.inventory, "utf8"));
    inventory.providers[0].models = [];
    const body = await expectStop(id, { inventory: await write("gone.json", inventory) });
    expect(body.alternative.id).toBe("claude-general");
  });
});

describe("onMissingModel", () => {
  const strictConfig = async (value: unknown = "needs-review") =>
    write("strict.json", { ...(await readExample()), onMissingModel: value });
  const partialInventory = async (models: Record<string, object[]>, orchestrator: object = {}) => {
    const inventory = JSON.parse(await readFile(inputs.inventory, "utf8"));
    for (const provider of inventory.providers) {
      provider.models = models[provider.providerInstanceId] ?? provider.models;
    }
    return write(`inventory-${randomUUID()}.json`, { ...inventory, ...orchestrator });
  };
  const stopped = { status: "needs-review", route: null, requestId: null, confidence: "low" };

  test.each([
    ["con alternativa", { codex: [] }, "claude-general"],
    ["sin alternativa", { codex: [], claudeAgent: [] }, null],
  ])("un inventario incompleto %s detiene decide y request sin reservar", async (_name, models, alternative) => {
    const config = await strictConfig();
    const id = (await cli("decide", ...args({ config }))).body.requestId;
    expect(id).toMatch(/^t3r-/);
    const inventory = await partialInventory(models);

    const decision = await cli("decide", ...args({ config, inventory }));
    expect(decision).toMatchObject({ code: 3, body: stopped });
    expect(decision.body.alternative?.id ?? null).toBe(alternative);
    expect(decision.body.reason).toContain("usa un modelo que no está en el inventario: demo-fast");

    // Ni la confirmación anterior ni la de la alternativa automática permiten reservar.
    const fallback = await cli("decide", ...args({ inventory: await partialInventory({ codex: [] }) }));
    expect(fallback.body.route.id).toBe("claude-general");
    for (const confirmation of [id, fallback.body.requestId]) {
      const log = join(dir, randomUUID(), "registro.jsonl");
      const request = await cli("request", ...args({ config, inventory }), "--log", log, "--confirm", confirmation);
      expect(request).toMatchObject({ code: 3, body: stopped });
      expect(request.body.alternative?.id ?? null).toBe(alternative);
      expect(request.body).not.toHaveProperty("arguments");
      expect(request.body).not.toHaveProperty("tool");
      await expect(access(log)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  test("un inventario complementario que aporta el modelo permite decidir y reservar", async () => {
    const config = await strictConfig();
    const complement = await write("complement.json", {
      providers: [{ providerInstanceId: "codex", canRunChildTask: true, models: [{ id: "demo-fast" }] }],
    });
    const combined = [...args({ config, inventory: await partialInventory({ codex: [] }) }), "--inventory", complement];
    const { code, body } = await cli("decide", ...combined);
    expect(code).toBe(0);
    expect(body).toMatchObject({ status: "proposed", route: { id: "codex-rapido" }, confidence: "high" });
    const log = join(dir, randomUUID(), "registro.jsonl");
    expect((await cli("request", ...combined, "--log", log, "--confirm", body.requestId)).code).toBe(0);
    expect((await readFile(log, "utf8")).trimEnd().split("\n")).toHaveLength(1);
  });

  test("elegir la alternativa a mano sigue permitido", async () => {
    const changes = { config: await strictConfig(), inventory: await partialInventory({ codex: [] }) };
    const { code, body } = await cli("decide", ...args(changes), "--route", "claude-general");
    expect(code).toBe(0);
    expect(body).toMatchObject({ status: "proposed", route: { id: "claude-general" } });
  });

  test("solo ofrece una alternativa que el modo de ejecución puede cumplir", async () => {
    const config = await strictConfig();
    const orchestrator = { parentThreadId: "hilo", runtimeMode: "auto-accept-edits", inheritedOptions: [] };
    for (const [instance, model, alternative] of [
      ["claudeAgent", "demo-advanced", "claude-general"],
      ["codex", "demo-standard", null],
    ] as const) {
      const inventory = await partialInventory(
        { codex: [] },
        { ...orchestrator, inheritedProviderInstanceId: instance, inheritedModel: model },
      );
      const { code, body } = await cli("decide", ...args({ config, inventory }), "--mode", "native");
      expect(code).toBe(3);
      expect(body).toMatchObject(stopped);
      expect(body.alternative?.id ?? null).toBe(alternative);
    }
  });

  test("la opción no cambia el requestId ni aparece en la salida", async () => {
    const omitted = await cli("decide", ...args());
    for (const value of ["fallback", "needs-review"]) {
      expect(await cli("decide", ...args({ config: await strictConfig(value) }))).toEqual(omitted);
    }
  });

  test("rechaza un valor inválido sin repetirlo", async () => {
    const result = await cli("decide", ...args({ config: await strictConfig("valor-privado") }));
    expect(result).toMatchObject({ code: 2, body: null });
    expect(result.stderr).toContain("onMissingModel");
    expect(result.stderr).not.toContain("valor-privado");
  });

  test("la configuración sin la opción se serializa igual", async () => {
    expect(configSchema.parse(await readExample())).not.toHaveProperty("onMissingModel");
  });
});

describe("--quota", () => {
  /** Tres rutas del mismo nivel y una regla que las compara. */
  async function setup(rule: object = { quotaTieBreak: true }) {
    const example = await readExample();
    const economy = example.routes[1];
    const routes = [
      example.routes[0], economy,
      { ...economy, id: "segunda", model: "demo-standard" },
      { ...economy, id: "tercera", instance: "claudeAgent", model: "demo-small", options: undefined },
    ];
    const rules = [example.rules[0], { ...example.rules[1], ...rule }];
    return args({ config: await write(`quota-config-${randomUUID()}.json`, { ...example, routes, rules }) });
  }
  const minutes = (value: number) => new Date(Date.now() + value * 60_000).toISOString();
  /** Lectura con un grupo por ruta. */
  const reading = async (margins: Record<string, number>, extra: object = {}) =>
    ["--quota", await write(`quota-${randomUUID()}.json`, {
      schemaVersion: 1,
      groups: Object.entries(margins).map(([id, remainingPercent]) => ({
        id, measuredAt: minutes(-1), complete: true, exhausted: false,
        windows: [{ id: "corta", remainingPercent, resetsAt: minutes(60) }], ...extra,
      })),
      routes: Object.keys(margins).map((route) => ({ route, groups: [route] })),
    })];
  const newLog = () => join(dir, randomUUID(), "registro.jsonl");
  const first = { "codex-rapido": 10, segunda: 30, tercera: 80 };
  const stopped = { status: "needs-review", route: null, confidence: "low" };

  async function expectStop(base: string[], quota: string[], id: string) {
    const log = newLog();
    const { code, body } = await cli("request", ...base, ...quota, "--log", log, "--confirm", id);
    expect(code).toBe(3);
    expect(body).toMatchObject(stopped);
    expect(body).not.toHaveProperty("arguments");
    await expect(access(log)).rejects.toMatchObject({ code: "ENOENT" });
    return body;
  }

  test("decide propone la ruta con más margen y request la reserva con otra lectura", async () => {
    const base = await setup();
    const proposal = await cli("decide", ...base, ...(await reading(first)));
    expect(proposal).toMatchObject({ code: 0, body: { route: { id: "tercera" }, alternative: { id: "segunda" } } });
    // El identificador es el de la misma ruta elegida a mano: la cuota no forma parte de él.
    const manual = await cli("decide", ...base, "--route", "tercera");
    expect(proposal.body.requestId).toBe(manual.body.requestId);

    const log = newLog();
    const again = await reading({ "codex-rapido": 9, segunda: 25, tercera: 60 });
    const request = await cli("request", ...base, ...again, "--log", log, "--confirm", proposal.body.requestId);
    expect(request).toMatchObject({ code: 0, body: { arguments: { clientRequestId: proposal.body.requestId } } });
    const entry = await readFile(log, "utf8");
    expect(entry.trimEnd().split("\n")).toHaveLength(1);
    for (const text of [entry, JSON.stringify(request.body)]) expect(text).not.toMatch(/quota|cuota|remaining/i);
  });

  test("si otra ruta pasa a ganar entre decide y request, se detiene sin reservar", async () => {
    const base = await setup();
    const { body: { requestId } } = await cli("decide", ...base, ...(await reading(first)));
    const body = await expectStop(base, await reading({ ...first, tercera: 20 }), requestId);
    expect(body.alternative.id).toBe("segunda");
    expect(body.requestId).not.toBe(requestId);
    expect(body.reason).toContain("Desempate por cuota restante");
    // Una lectura vencida recupera el orden del catálogo: también es otra ruta.
    await expectStop(base, await reading(first, { measuredAt: minutes(-16) }), requestId);
    await expectStop(base, [], requestId);
  });

  test("si la ruta confirmada se agota entre decide y request, se detiene sin reservar", async () => {
    const cases: [string[], string[], Record<string, number>][] = [
      [await setup(), [], { "codex-rapido": 0, segunda: 0, tercera: 0 }],
      [await setup(), ["--route", "segunda"], { "codex-rapido": 50, segunda: 0, tercera: 80 }],
      [await setup({}), [], { "codex-rapido": 0, segunda: 30, tercera: 80 }],
    ];
    for (const [base, route, exhausted] of cases) {
      const proposal = await cli("decide", ...base, ...route, ...(await reading(first)));
      expect(proposal.code).toBe(0);
      const body = await expectStop([...base, ...route], await reading(exhausted), proposal.body.requestId);
      expect(body.reason).toContain("cuota agotada");
      expect(body.requestId).toBeNull();
    }
  });

  test("una ruta agotada solo ofrece una alternativa que el modo de ejecución puede cumplir", async () => {
    const inventory = JSON.parse(await readFile(inputs.inventory, "utf8"));
    inputs.inventory = await write("quota-native.json", {
      ...inventory, parentThreadId: "hilo", runtimeMode: "auto-accept-edits",
      inheritedProviderInstanceId: "codex", inheritedModel: "demo-fast",
      inheritedOptions: [{ id: "reasoningEffort", value: "medium" }],
    });
    const base = await setup();
    const quota = await reading({ segunda: 0, "codex-rapido": 50, tercera: 80 });
    const fits = await cli("decide", ...base, ...quota, "--mode", "native", "--route", "segunda");
    expect(fits).toMatchObject({ code: 3, body: { ...stopped, alternative: { id: "codex-rapido" } } });
    const other = await cli("decide", ...base, ...(await reading({ "codex-rapido": 0 })), "--mode", "native", "--route", "codex-rapido");
    expect(other).toMatchObject({ code: 3, body: { ...stopped, alternative: null } });
    // La ganadora no cabe en el modo: se detiene, sin pasar a la que sí cabe.
    const winner = await cli("decide", ...base, ...(await reading(first)), "--mode", "native");
    expect(winner).toMatchObject({ code: 3, body: stopped });
    expect(winner.body.reason).toContain("El modo native no puede cumplir la ruta tercera");
  });

  test("un modelo ausente no compite", async () => {
    const inventory = JSON.parse(await readFile(inputs.inventory, "utf8"));
    inventory.providers[1].models = [{ id: "demo-advanced" }];
    inputs.inventory = await write("quota-partial.json", inventory);
    const { body } = await cli("decide", ...(await setup()), ...(await reading(first)));
    expect(body.route.id).toBe("segunda");
  });

  test("un archivo inválido o ausente da código 2 sin citarlo ni reservar", async () => {
    const base = await setup();
    const { body: { requestId } } = await cli("decide", ...base);
    const invalid = await write("quota-invalid.json", { schemaVersion: 1, "dato-privado": "dato-privado" });
    const repeated = (remainingPercent: number) => ({ id: "dato-privado", remainingPercent, resetsAt: minutes(60) });
    const [, ambiguous = ""] = await reading(first, { windows: [repeated(80), repeated(0)] });
    for (const path of [invalid, ambiguous, join(dir, "no-existe.json"), ""]) {
      const log = newLog();
      const result = await cli("request", ...base, "--quota", path, "--log", log, "--confirm", requestId);
      expect(result).toMatchObject({ code: 2, body: null });
      expect(result.stderr).not.toContain("dato-privado");
      await expect(access(log)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  test("quotaTieBreak solo se admite en reglas de nivel", async () => {
    const base = await setup({ tier: undefined, route: "segunda", quotaTieBreak: true });
    const result = await cli("decide", ...base);
    expect(result).toMatchObject({ code: 2, body: null });
    expect(result.stderr).toContain("quotaTieBreak");
  });
});

describe("verify", () => {
  const request = {
    project: "demo",
    policyVersion: "p-1",
    tool: "t3_thread_launch",
    arguments: {
      title: "T",
      clientRequestId: "t3r-1",
      modelSelection: { instanceId: "antigravity", model: "demo-reasoning", options: { thought_level: "high" } },
      runtimeMode: "auto-accept-edits",
    },
    expectedExecutedModels: ["demo-reasoning-high"],
  };
  const launch = {
    threadId: "hilo",
    runId: "turno-1",
    modelSelection: {
      instanceId: "antigravity",
      model: "demo-reasoning",
      options: [{ id: "thought_level", value: "high" }],
    },
    status: "preparing",
  };
  const firstRun = {
    runId: "turno-1",
    status: "completed",
    providerInstanceId: "antigravity",
    model: "demo-reasoning",
    executedModel: "demo-reasoning-high",
  };
  const read = (run: object, thread: object = {}) => ({
    thread: { threadId: "hilo", runtimeMode: "auto-accept-edits", model: "se-ignora", ...thread },
    recentRuns: [{ ...firstRun, runId: "turno-2", executedModel: "otro" }, { ...firstRun, ...run }],
  });

  async function verify(launchValue: object, threadValue?: object, ...extra: string[]) {
    const thread = threadValue ? ["--thread", await write("thread.json", threadValue)] : [];
    return cli(
      "verify",
      "--request",
      await write("request.json", request),
      "--launch",
      await write("launch.json", launchValue),
      ...thread,
      ...extra,
    );
  }

  test("verifica el turno inicial por su modelo efectivo", async () => {
    expect(await verify(launch, read({}))).toMatchObject({
      code: 0,
      body: { status: "verified", executedModel: "demo-reasoning-high", requestId: "t3r-1" },
    });
  });

  test("detecta un hilo anterior devuelto con otra ruta", async () => {
    const reused = { ...launch, modelSelection: { instanceId: "codex", model: "demo-fast" } };
    expect(await verify(reused, read({}))).toMatchObject({ code: 3, body: { status: "mismatch" } });
  });

  test("detecta una opción del modelo que T3 no aplicó", async () => {
    const changed = { ...launch, modelSelection: { ...launch.modelSelection, options: [] } };
    expect(await verify(changed, read({}))).toMatchObject({ code: 3, body: { status: "mismatch" } });
  });

  test.each([
    ["otro modelo efectivo", { executedModel: "demo-reasoning" }, {}],
    ["otro modelo en el turno", { model: "otro" }, {}],
    ["otro proveedor en el turno", { providerInstanceId: "codex" }, {}],
    ["otro permiso", {}, { runtimeMode: "full-access" }],
    ["otro hilo", {}, { threadId: "ajeno" }],
  ])("rechaza %s", async (_name, run, thread) => {
    expect(await verify(launch, read(run, thread))).toMatchObject({ code: 3, body: { status: "mismatch" } });
  });

  test("--log agrega una línea por verificación con ruta, versión, tiempo y resultado", async () => {
    const log = join(dir, "estado", "registro.jsonl");
    await verify(launch, undefined, "--log", log);
    await verify(launch, read({ startedAt: "2026-01-01T00:00:00Z" }), "--log", log);
    const lines = (await readFile(log, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
    expect(lines.map(({ status }) => status)).toEqual(["unverified", "verified"]);
    expect(lines[1]).toMatchObject({
      loggedAt: expect.any(String),
      project: "demo",
      taskId: "T",
      policyVersion: "p-1",
      instance: "antigravity",
      model: "demo-reasoning",
      startedAt: "2026-01-01T00:00:00Z",
    });
  });

  test("si el registro falla, avisa y conserva el resultado", async () => {
    const result = await verify(launch, read({}), "--log", dir);
    expect(result).toMatchObject({ code: 0, body: { status: "verified" } });
    expect(result.stderr).toContain("No se pudo escribir el registro");
  });

  test("sin evidencia del modelo efectivo no da éxito", async () => {
    expect(await verify(launch)).toMatchObject({ code: 3, body: { status: "unverified" } });
    expect(await verify(launch, read({ executedModel: undefined }))).toMatchObject({
      code: 3,
      body: { status: "unverified" },
    });
    expect(await verify(launch, read({ runId: "turno-0" }))).toMatchObject({
      code: 3,
      body: { status: "unverified" },
    });
  });
});
