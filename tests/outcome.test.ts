import { randomUUID } from "node:crypto";
import { access, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { buildDispatchRequest, type Execution } from "../src/adapters/t3-dispatch.ts";
import { run } from "../src/run.ts";
import { configSchema, taskSchema } from "../src/schema.ts";

const root = join(import.meta.dirname, "..");
const fixture = (name: string) => join(root, "fixtures", name);
const exampleConfig = join(root, "t3-router.config.example.json");
const readFixture = async (path: string) => JSON.parse(await readFile(path, "utf8"));

/** Identificadores calculados con el motor de 32abf56, antes de guardar la ficha y el resultado. */
const WORK = "t3r-68fa7c14ec89f0221004afd49a819a0e";
const CHILD = "hilo-hijo";

let dir: string;
let log: string;
beforeAll(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "t3-router-")));
});
afterAll(() => rm(dir, { recursive: true, force: true }));
beforeEach(() => {
  log = join(dir, `${randomUUID()}.jsonl`);
});

async function write(value: unknown) {
  const path = join(dir, `${randomUUID()}.json`);
  await writeFile(path, JSON.stringify(value));
  return path;
}

async function cli(...argv: string[]) {
  let stdout = "";
  let stderr = "";
  const code = await run(argv, { stdout: (text) => (stdout += text), stderr: (text) => (stderr += text) });
  return { code, stdout, stderr, body: stdout ? JSON.parse(stdout) : null };
}

const seed = (...entries: object[]) => writeFile(log, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
const readLines = async () => (await readFile(log, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));

/** Propone, confirma y prepara con la ficha de demostración y los cambios indicados. */
async function prepare({ task = {}, config = {}, extra = [] }: { task?: object; config?: object; extra?: string[] } = {}) {
  const args = [
    "--config", await write({ ...(await readFixture(exampleConfig)), ...config }),
    "--task", await write({ ...(await readFixture(fixture("demo-bugfix.json"))), ...task }),
    "--plan", fixture("plan.md"),
    "--inventory", fixture("inventory.json"),
    ...extra,
  ];
  const { body } = await cli("decide", ...args);
  return cli("request", ...args, "--log", log, "--confirm", body.requestId);
}

const accepted = {
  result: "accepted", criteriaTotal: 8, criteriaFirstPass: 7, corrections: 1, userInterventions: 0, cause: "executor",
};
const outcome = async (value: object, ...extra: string[]) =>
  cli("outcome", "--work", WORK, "--result", await write(value), "--log", log, ...extra);

/** Registra un turno del hilo ejecutor con el estado que informa T3. */
async function verify(request: object, status: string, runId = "turno-1", threadId = CHILD) {
  const selection = { instanceId: "codex", model: "demo-fast", options: [{ id: "reasoningEffort", value: "medium" }] };
  const launch = await write({ threadId, runId, modelSelection: selection });
  const thread = await write({
    thread: { threadId, runtimeMode: "auto-accept-edits" },
    recentRuns: [{ runId, status, providerInstanceId: "codex", model: "demo-fast", executedModel: "demo-fast" }],
  });
  return cli("verify", "--request", await write(request), "--launch", launch, "--thread", thread, "--log", log);
}

describe("reserva", () => {
  test("guarda la clasificación y la ruta sin cambiar la salida de request", async () => {
    const { code, stdout, stderr } = await prepare();
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    // Salida literal de 32abf56 para la misma ficha.
    expect(stdout).toBe(`${JSON.stringify({
      project: "proyecto-de-ejemplo",
      policyVersion: "0.3.0-sample",
      expectedExecutedModels: ["demo-fast"],
      tool: "t3_thread_launch",
      arguments: {
        title: "DEMO-01",
        clientRequestId: WORK,
        modelSelection: { instanceId: "codex", model: "demo-fast", options: { reasoningEffort: "medium" } },
        runtimeMode: "auto-accept-edits",
      },
    }, null, 2)}\n`);
    expect(await readLines()).toEqual([{
      loggedAt: expect.any(String),
      status: "prepared",
      reservationId: expect.any(String),
      project: "proyecto-de-ejemplo",
      taskId: "DEMO-01",
      policyVersion: "0.3.0-sample",
      mode: "thread",
      requestId: WORK,
      workId: WORK,
      orchestratorThreadId: null,
      threadId: null,
      kind: "bugfix",
      complexity: "low",
      risk: "low",
      instance: "codex",
      model: "demo-fast",
      options: { reasoningEffort: "medium" },
      routeId: "codex-rapido",
      tier: "economy",
      manual: false,
      attempt: 1,
    }]);
  });

  test("distingue la ruta manual, el intento y una ruta sin nivel ni opciones", async () => {
    const { routes } = await readFixture(exampleConfig);
    const { tier: _tier, ...general } = routes[0];
    const config = { routes: [general, routes[1]], rules: [] };
    await prepare({ config, extra: ["--route", "claude-general", "--attempt", "2"] });
    await prepare({ config, task: { manualRoute: "codex-rapido" } });
    const [first, second] = await readLines();
    expect(first).toMatchObject({ routeId: "claude-general", manual: true, attempt: 2, options: {} });
    expect(first).not.toHaveProperty("tier");
    expect(second).toMatchObject({ routeId: "codex-rapido", manual: true, attempt: 1 });
  });
});

describe("reservas intactas", () => {
  test("tras cerrar, repetir request sigue bloqueado y explica que T3 no respondió", async () => {
    await prepare();
    expect((await outcome({ ...accepted, result: "abandoned", cause: "environment" })).code).toBe(0);
    const before = await readFile(log, "utf8");
    const { code, body } = await prepare();
    expect(code).toBe(3);
    expect(body).not.toHaveProperty("arguments");
    expect(body.reason).toContain("pudo llegar a T3");
    expect(body.previousDispatches).toMatchObject([{ status: "prepared" }, { status: "closed", threadId: null }]);
    expect(await readFile(log, "utf8")).toBe(before);
  });

  test("un cierre no oculta que T3 ya respondió", async () => {
    const { body: request } = await prepare();
    await verify(request, "completed");
    await outcome(accepted);
    const { code, body } = await prepare();
    expect(code).toBe(3);
    expect(body.reason).toContain("ya tiene un envío");
  });

  test("un cierre cuya reserva se dañó sigue bloqueando", async () => {
    await prepare();
    await outcome(accepted);
    const [, closed] = await readLines();
    await writeFile(log, `{"dañada\n${JSON.stringify(closed)}\n`);
    expect((await prepare()).code).toBe(3);
  });

  test("agrega solo la línea del cierre, con los datos de la reserva", async () => {
    await prepare({ extra: ["--checkout", dir] });
    const before = await readFile(log, "utf8");
    const reservation = JSON.parse(before);
    expect(reservation.requestId).not.toBe(WORK);
    const { code, body } = await outcome(accepted);
    expect(code).toBe(0);
    expect(body).toMatchObject({ status: "closed", recorded: true, workId: WORK, ...accepted });
    const after = await readFile(log, "utf8");
    expect(after.startsWith(before)).toBe(true);
    expect(JSON.parse(after.slice(before.length))).toEqual({
      loggedAt: expect.any(String), status: "closed", project: "proyecto-de-ejemplo", taskId: "DEMO-01",
      requestId: reservation.requestId, workId: WORK, threadId: null, ...accepted,
    });
  });

  test("sin reserva previa no escribe nada", async () => {
    expect(await outcome(accepted)).toMatchObject({ code: 3, body: { status: "needs-review", workId: WORK } });
    await expect(access(log)).rejects.toMatchObject({ code: "ENOENT" });

    // Una respuesta de T3 o la reserva de otro trabajo no son una reserva de este.
    await seed(
      { loggedAt: "2026-01-01T00:00:00Z", status: "verified", requestId: WORK, threadId: CHILD },
      { loggedAt: "2026-01-01T00:00:00Z", status: "prepared", requestId: "t3r-otro", workId: "t3r-otro", threadId: null },
    );
    const before = await readFile(log, "utf8");
    expect((await outcome(accepted, "--replace")).code).toBe(3);
    expect(await readFile(log, "utf8")).toBe(before);
  });

  test("un cierre no cuenta como turno ni como hilo en verify", async () => {
    const { body: request } = await prepare();
    await outcome(accepted);
    // Un cierre alterado tampoco puede apropiarse del trabajo.
    const [reservation, closed] = await readLines();
    await seed(reservation, { ...closed, threadId: "hilo-ajeno", runId: "turno-1", childState: "result-available" });
    const { code, body } = await verify(request, "completed");
    expect(code).toBe(0);
    expect(body).toMatchObject({ status: "verified", alreadyLogged: false });
  });
});

describe("identificadores", () => {
  const existing = { type: "existing-worktree", path: "/ficticio/wt" } as const;
  test.each<[string, number, Execution, string, string]>([
    ["codex-rapido", 1, { mode: "thread", checkout: { type: "current" } }, WORK, WORK],
    ["codex-rapido", 2, { mode: "thread", checkout: { type: "current" } },
      "t3r-134bb71b017297a8136e3b7a1e038551", "t3r-134bb71b017297a8136e3b7a1e038551"],
    ["claude-general", 1, { mode: "thread", checkout: { type: "current" } },
      "t3r-76147f3efdad3ca14cd96a68edaf1046", "t3r-76147f3efdad3ca14cd96a68edaf1046"],
    ["codex-rapido", 1, { mode: "thread", checkout: existing }, WORK, "t3r-659834052a1379bf9eba21c827e37716"],
    ["codex-rapido", 1, { mode: "delegate", checkout: { type: "current" } }, WORK, "t3r-17c337d1c72186156a2cddc4e923c160"],
    ["codex-rapido", 1, { mode: "delegate", checkout: existing }, WORK, "t3r-e111bb32f678d796d0be6c01f06631bd"],
    ["codex-rapido", 1, { mode: "delegate", checkout: { type: "new-worktree" } }, WORK, "t3r-315371ac2a5e8c8c14f7bea80195aa8e"],
    ["codex-rapido", 1, { mode: "native", checkout: { type: "current" } }, WORK, "t3r-21deecac13d4d6c355734bf93cc58b8d"],
  ])("%s, intento %i, %o conserva workId y requestId", async (routeId, attempt, execution, workId, requestId) => {
    const config = configSchema.parse(await readFixture(exampleConfig));
    const task = taskSchema.parse(await readFixture(fixture("demo-bugfix.json")));
    const route = config.routes.find(({ id }) => id === routeId);
    if (!route) throw new Error(`Falta la ruta ${routeId}.`);
    const plan = await readFile(fixture("plan.md"), "utf8");
    const request = buildDispatchRequest(task, config, route, plan, attempt, execution, "hilo-orquestador");
    expect(request.arguments.clientRequestId).toBe(requestId);
    expect(request.workId ?? request.arguments.clientRequestId).toBe(workId);
  });
});

describe("privacidad", () => {
  test("un kind desconocido se guarda como other, sin repetirlo", async () => {
    const result = await prepare({ task: { kind: "cliente-confidencial" } });
    expect(result.code).toBe(0);
    expect((await readLines())[0].kind).toBe("other");
    expect((await readFile(log, "utf8")) + result.stdout + result.stderr).not.toContain("cliente-confidencial");
  });

  test("guarda los kinds genéricos y los que nombra la configuración", async () => {
    const rules = [{ id: "propia", when: { kinds: ["importacion"] }, route: "claude-general", reason: "Propia." }];
    await prepare({ config: { rules }, task: { kind: "importacion" } });
    await prepare({ config: { rules }, task: { id: "DEMO-02", kind: "refactor" } });
    expect((await readLines()).map(({ kind }) => kind)).toEqual(["importacion", "refactor"]);
  });

  test.each<[string, object]>([
    ["campo extra", { nota: "dato privado" }],
    ["resultado desconocido", { result: "dato privado" }],
    ["causa en texto", { cause: "dato privado" }],
    ["texto en un número", { corrections: "dato privado" }],
    ["número negativo", { userInterventions: -1 }],
    ["número con decimales", { corrections: 1.5 }],
    ["campo ausente", { userInterventions: undefined }],
    ["más criterios cumplidos que totales", { criteriaFirstPass: 9 }],
    ["correcciones sin causa", { cause: "none" }],
    ["rechazo sin causa", { result: "rejected", corrections: 0, cause: "none" }],
    ["relevo sin causa", { result: "accepted-after-takeover", corrections: 0, cause: "none" }],
  ])("rechaza un resultado con %s", async (_name, changes) => {
    await prepare();
    const before = await readFile(log, "utf8");
    const result = await outcome({ ...accepted, ...changes });
    expect(result).toMatchObject({ code: 2, body: null });
    expect(result.stderr).toContain("el resultado");
    expect(result.stderr).not.toContain("dato privado");
    expect(await readFile(log, "utf8")).toBe(before);
  });

  test.each(["--work", "--result", "--log"])("outcome exige %s", async (name) => {
    const args = ["--work", WORK, "--result", await write(accepted), "--log", log];
    args.splice(args.indexOf(name), 2);
    const result = await cli("outcome", ...args);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(name);
  });
});

describe("pendientes", () => {
  const reserved = (taskId: string, changes: object = {}) => ({
    loggedAt: "2026-01-01T00:00:00Z", status: "prepared", project: "proyecto-de-ejemplo", taskId,
    requestId: `t3r-${taskId}`, workId: `t3r-${taskId}`, threadId: null, kind: "docs", ...changes,
  });
  const finished = (taskId: string, childState = "result-available") => ({
    loggedAt: "2026-01-01T01:00:00Z", status: "verified", requestId: `t3r-${taskId}`, workId: `t3r-${taskId}`,
    threadId: `hilo-${taskId}`, runId: "turno-1", childState,
  });
  const closed = (taskId: string) => ({ ...finished(taskId), status: "closed", threadId: null, childState: undefined });

  test("verify lo indica en su salida y no en el registro, hasta que se cierra", async () => {
    const { body: request } = await prepare();
    expect((await verify(request, "running")).body).not.toHaveProperty("outcomePending");
    expect(await verify(request, "completed")).toMatchObject({ code: 0, body: { status: "verified", outcomePending: true } });
    // Una corrección en curso reabre el trabajo.
    expect((await verify(request, "running", "turno-2")).body).not.toHaveProperty("outcomePending");
    expect((await verify(request, "failed", "turno-2")).body.outcomePending).toBe(true);
    expect(await readFile(log, "utf8")).not.toContain("outcomePending");
    await outcome(accepted);
    expect((await verify(request, "completed")).body).not.toHaveProperty("outcomePending");
  });

  test("verify no cuenta reservas antiguas ni el estado de otro hilo", async () => {
    const { body: request } = await prepare();
    await verify(request, "running");
    const foreign = await verify(request, "completed", "turno-1", "hilo-ajeno");
    expect(foreign).toMatchObject({ code: 3, body: { status: "mismatch" } });
    expect(foreign.body).not.toHaveProperty("outcomePending");

    const { kind: _kind, ...old } = (await readLines())[0];
    await seed(old);
    const result = await verify(request, "completed");
    expect(result.code).toBe(0);
    expect(result.body).not.toHaveProperty("outcomePending");
  });

  test("request avisa por stderr sin cambiar la salida ni el código", async () => {
    const reference = await prepare();
    await seed(reserved("A"), finished("A"), reserved("B"), finished("B", "failed"));
    const result = await prepare();
    expect({ code: result.code, stdout: result.stdout }).toEqual({ code: 0, stdout: reference.stdout });
    expect(result.stderr).toContain("sin cierre: 2. A (t3r-A), B (t3r-B). ");
  });

  test("request solo cuenta trabajos nuevos, terminados, sin cierre y del mismo proyecto", async () => {
    await seed(
      reserved("antiguo", { kind: undefined }), finished("antiguo"),
      reserved("en-curso"), finished("en-curso", "working"),
      reserved("sin-respuesta"),
      reserved("cerrado"), finished("cerrado"), closed("cerrado"),
      reserved("ajeno", { project: "otro-proyecto" }), finished("ajeno"),
      finished("sin-reserva"),
    );
    expect(await prepare()).toMatchObject({ code: 0, stderr: "" });
  });

  test("request nombra hasta cinco", async () => {
    const tasks = ["A", "B", "C", "D", "E", "F", "G"];
    await seed(...tasks.flatMap((id) => [reserved(id), finished(id)]));
    const { stderr } = await prepare();
    expect(stderr).toContain("sin cierre: 7. ");
    expect(stderr).toContain("E (t3r-E) y 2 más");
    expect(stderr).not.toContain("t3r-F");
  });

  test("un envío bloqueado no agrega el aviso", async () => {
    await prepare();
    await writeFile(log, `${await readFile(log, "utf8")}${[reserved("A"), finished("A")].map((line) => `${JSON.stringify(line)}\n`).join("")}`);
    expect(await prepare()).toMatchObject({ code: 3, stderr: "" });
  });
});

describe("último cierre", () => {
  test("repetir el mismo cierre no agrega otra línea", async () => {
    await prepare();
    await outcome(accepted);
    const before = await readFile(log, "utf8");
    for (const extra of [[], ["--replace"]]) {
      expect(await outcome(accepted, ...extra)).toMatchObject({ code: 0, body: { status: "closed", recorded: false } });
    }
    expect(await readFile(log, "utf8")).toBe(before);
  });

  test("un cierre distinto exige --replace y vale el último", async () => {
    await prepare();
    await outcome(accepted);
    const before = await readFile(log, "utf8");
    const changed = { ...accepted, result: "rejected" };
    expect(await outcome(changed)).toMatchObject({
      code: 3, body: { status: "needs-review", previousOutcome: accepted },
    });
    expect(await readFile(log, "utf8")).toBe(before);

    expect(await outcome(changed, "--replace")).toMatchObject({ code: 0, body: { recorded: true, result: "rejected" } });
    expect((await readFile(log, "utf8")).startsWith(before)).toBe(true);
    expect(await outcome(changed)).toMatchObject({ code: 0, body: { recorded: false } });
    expect((await outcome(accepted)).code).toBe(3);
    // Volver al primero también es un cambio respecto del vigente.
    expect((await outcome(accepted, "--replace")).body.recorded).toBe(true);
    expect((await readLines()).map(({ status, result }) => result ?? status)).toEqual([
      "prepared", "accepted", "rejected", "accepted",
    ]);
  });
});
