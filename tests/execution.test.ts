import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { run } from "../src/run.ts";

const root = join(import.meta.dirname, "..");
const fixture = (name: string) => join(root, "fixtures", name);

/** Valor de referencia del formato histórico para la ficha y el plan de demostración. */
const HISTORICAL_ID = "t3r-68fa7c14ec89f0221004afd49a819a0e";
const PARENT = "hilo-orquestador";
const CHILD = "hilo-hijo";

let dir: string;
/** Carpeta real que hace de worktree existente. */
let worktree: string;
let log: string;
beforeAll(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "t3-router-")));
  worktree = join(dir, "wt");
  await mkdir(worktree);
});
afterAll(() => rm(dir, { recursive: true, force: true }));
beforeEach(() => {
  log = join(dir, randomUUID(), "registro.jsonl");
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
  return { code, stderr, body: stdout ? JSON.parse(stdout) : null };
}

const readLog = async () => (await readFile(log, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));

async function seedLog(...entries: object[]) {
  await mkdir(dirname(log), { recursive: true });
  await writeFile(log, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
}

/** Inventario ficticio con los datos del orquestador: Codex con `demo-fast` y permisos completos. */
async function inventory(changes: object = {}, provider: object = {}) {
  const { providers } = JSON.parse(await readFile(fixture("inventory.json"), "utf8"));
  return write({
    parentThreadId: PARENT,
    inheritedProviderInstanceId: "codex",
    inheritedModel: "demo-fast",
    inheritedOptions: [{ id: "reasoningEffort", value: "medium" }],
    runtimeMode: "full-access",
    providers: providers.map((entry: object) => ({ canRunCrossProviderChildTask: true, ...entry, ...provider })),
    ...changes,
  });
}

async function config(changes: object = {}) {
  const example = JSON.parse(await readFile(join(root, "t3-router.config.example.json"), "utf8"));
  return write({ ...example, ...changes });
}

async function inputs(paths: { config?: string; inventory?: string } = {}) {
  return [
    "--config", paths.config ?? join(root, "t3-router.config.example.json"),
    "--task", fixture("demo-bugfix.json"),
    "--plan", fixture("plan.md"),
    "--inventory", paths.inventory ?? (await inventory()),
  ];
}

/** Propone, confirma y prepara, como hace la skill. */
async function prepare(...extra: string[]) {
  const args = [...(await inputs()), ...extra];
  const { body } = await cli("decide", ...args);
  return cli("request", ...args, "--log", log, "--confirm", body.requestId);
}

describe("modo de ejecución", () => {
  test("sin modo conserva el hilo y el identificador histórico", async () => {
    const { body } = await cli("decide", ...(await inputs()));
    expect(body).toMatchObject({
      requestId: HISTORICAL_ID,
      runtimeMode: "auto-accept-edits",
      execution: { mode: "thread", checkout: { type: "current" } },
    });
  });

  test("la configuración elige el modo y --mode lo cambia", async () => {
    const args = await inputs({ config: await config({ executionMode: "delegate" }) });
    expect((await cli("decide", ...args)).body.execution.mode).toBe("delegate");
    expect((await cli("decide", ...args, "--mode", "thread")).body).toMatchObject({
      requestId: HISTORICAL_ID,
      execution: { mode: "thread" },
    });
  });

  test("rechaza modos y checkouts desconocidos", async () => {
    expect((await cli("decide", ...(await inputs()), "--mode", "otro")).code).toBe(2);
    expect((await cli("decide", ...(await inputs()), "--checkout", "relativo")).code).toBe(2);
    expect((await cli("decide", ...(await inputs({ config: await config({ executionMode: "otro" }) })))).code).toBe(2);
  });

  test("el modo y el checkout no cambian el modelo, pero exigen otra confirmación", async () => {
    const variants = [
      [],
      ["--checkout", worktree],
      ["--mode", "delegate"],
      ["--mode", "delegate", "--checkout", "new-worktree"],
      ["--mode", "delegate", "--checkout", worktree],
    ];
    const ids = new Set<string>();
    for (const variant of variants) {
      const { code, body } = await cli("decide", ...(await inputs()), ...variant);
      expect(code).toBe(0);
      expect(body.route.id).toBe("codex-rapido");
      ids.add(body.requestId);
    }
    expect(ids.size).toBe(variants.length);
    const stale = await cli(
      "request", ...(await inputs()), "--mode", "delegate", "--log", log, "--confirm", HISTORICAL_ID,
    );
    expect(stale).toMatchObject({ code: 3, body: { status: "needs-review", route: null } });
    await expect(readFile(log)).rejects.toThrow("ENOENT");
  });
});

describe("solicitudes por mecanismo", () => {
  test("delegate prepara delegate_task con ruta, permisos e identificadores confirmados", async () => {
    const { code, body } = await prepare("--mode", "delegate");
    expect(code).toBe(0);
    expect(body).toMatchObject({
      tool: "delegate_task",
      workId: HISTORICAL_ID,
      orchestratorThreadId: PARENT,
      checkout: { type: "current" },
    });
    expect(body.arguments).toEqual({
      title: "DEMO-01",
      clientRequestId: expect.stringMatching(/^t3r-[0-9a-f]{32}$/),
      role: "implementation",
      mode: "async",
      isolation: "shared",
      target: { providerInstanceId: "codex", model: "demo-fast", options: { reasoningEffort: "medium" } },
      runtimeMode: "auto-accept-edits",
    });
  });

  test("entre proveedores vacía las opciones heredadas si la ruta no tiene", async () => {
    const { body } = await prepare("--mode", "delegate", "--route", "claude-general");
    expect(body.arguments.target).toEqual({
      providerInstanceId: "claudeAgent", model: "demo-advanced", options: {},
    });
  });

  test("un worktree nuevo se aísla y advierte que faltan los cambios locales", async () => {
    const extra = ["--mode", "delegate", "--checkout", "new-worktree"];
    const proposal = await cli("decide", ...(await inputs()), ...extra);
    expect(proposal.body.execution.checkoutNote).toContain("no incluye los cambios locales");
    expect((await prepare(...extra)).body.arguments.isolation).toBe("worktree");
  });

  test("un hilo desde un worktree existente lo recibe en workspaceStrategy", async () => {
    const { body } = await prepare("--checkout", worktree);
    expect(body.arguments.workspaceStrategy).toEqual({ type: "existing_worktree", worktreePath: worktree });
  });

  test("un worktree dado por un enlace simbólico se fija con su ruta real, la que informa T3", async () => {
    const link = join(dir, `enlace-${randomUUID()}`);
    await symlink(worktree, link);
    const linked = await prepare("--mode", "delegate", "--checkout", link);
    expect(linked.body.checkout).toEqual({ type: "existing-worktree", path: worktree });
    const direct = await cli("decide", ...(await inputs()), "--mode", "delegate", "--checkout", `${worktree}/`);
    expect(direct.body.requestId).toBe(linked.body.arguments.clientRequestId);
  });

  test("rechaza un worktree que no existe o no es una carpeta", async () => {
    for (const path of [join(dir, "no-existe"), await write({})]) {
      const { code, stderr } = await cli("decide", ...(await inputs()), "--checkout", path);
      expect(code).toBe(2);
      expect(stderr).toContain("--checkout");
    }
  });

  test("native solo se prepara si el orquestador ya tiene la ruta completa", async () => {
    // El ejemplo pide auto-accept-edits: un subagente nativo de un orquestador en full-access no lo respeta.
    const broader = await cli("decide", ...(await inputs()), "--mode", "native");
    expect(broader).toMatchObject({ code: 3, body: { status: "needs-review", route: null } });
    const same = await inputs({ config: await config({ runtimeMode: "full-access" }) });
    expect((await cli("decide", ...same, "--mode", "native")).code).toBe(0);
  });

  test.each<[string, string, string[], object, object]>([
    ["faltan datos del orquestador", "parentThreadId", ["--mode", "delegate"], { parentThreadId: undefined }, {}],
    ["permiso superior", "supera el del orquestador", ["--mode", "delegate"], { runtimeMode: "approval-required" }, {}],
    ["permiso no admitido", "no admite el permiso", ["--mode", "delegate"], {}, { runtimeModes: ["full-access"] }],
    [
      "otro proveedor sin soporte", "otro proveedor", ["--mode", "delegate", "--route", "claude-general"],
      {}, { canRunCrossProviderChildTask: false },
    ],
    [
      "opción no admitida", "no admite la opción", ["--mode", "delegate"],
      {}, { models: [{ id: "demo-fast", options: [{ id: "reasoningEffort", values: ["low"] }] }] },
    ],
    ["nativo con otro modelo", "instancia y el modelo", ["--mode", "native"], { inheritedModel: "otro" }, {}],
    ["nativo con otras opciones", "opciones", ["--mode", "native"], { inheritedOptions: [] }, {}],
    ["nativo en worktree nuevo", "worktree nuevo", ["--mode", "native", "--checkout", "new-worktree"], {}, {}],
    ["hilo en worktree nuevo", "worktree nuevo", ["--checkout", "new-worktree"], {}, {}],
  ])("se detiene sin sustituir la ruta: %s", async (_name, reason, extra, changes, provider) => {
    const args = await inputs({ inventory: await inventory(changes, provider) });
    const { code, body } = await cli("decide", ...args, ...extra);
    expect(code).toBe(3);
    expect(body).toMatchObject({ status: "needs-review", route: null, requestId: null, confidence: "low" });
    expect(body.reason).toContain(reason);
    await expect(readFile(log)).rejects.toThrow("ENOENT");
  });
});

describe("un solo envío por trabajo", () => {
  test("reserva antes de enviar: sin respuesta registrada bloquea la repetición", async () => {
    expect((await prepare("--mode", "delegate")).code).toBe(0);
    expect(await readLog()).toMatchObject([
      { status: "prepared", mode: "delegate", workId: HISTORICAL_ID, orchestratorThreadId: PARENT, threadId: null },
    ]);
    const { code, body } = await prepare("--mode", "delegate");
    expect(code).toBe(3);
    expect(body).not.toHaveProperty("arguments");
    expect(body.reason).toContain("pudo llegar a T3");
    expect(body.previousDispatches).toMatchObject([{ status: "prepared", threadId: null }]);
    expect(await readLog()).toHaveLength(1);
  });

  test("dos solicitudes simultáneas solo preparan un envío", async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => prepare("--mode", "delegate")));
    expect(results.filter(({ code }) => code === 0)).toHaveLength(1);
  });

  test("cambiar de modo no reenvía un trabajo del registro histórico", async () => {
    await seedLog({
      loggedAt: "2026-12-17T22:04:00.000Z", status: "verified", requestId: HISTORICAL_ID, threadId: "hilo-antiguo",
    });
    for (const mode of ["thread", "delegate"]) {
      const { code, body } = await prepare("--mode", mode);
      expect(code).toBe(3);
      expect(body.previousDispatches).toEqual([
        { threadId: "hilo-antiguo", status: "verified", loggedAt: "2026-12-17T22:04:00.000Z" },
      ]);
    }
  });

  test("volver a hilo no reenvía un trabajo delegado; un intento explícito sí", async () => {
    await prepare("--mode", "delegate");
    expect((await prepare()).code).toBe(3);
    expect((await prepare("--checkout", worktree)).code).toBe(3);
    expect((await prepare("--attempt", "2")).code).toBe(0);
  });

  test("si no puede reservar, no entrega la solicitud", async () => {
    await mkdir(dirname(dirname(log)), { recursive: true });
    await writeFile(dirname(log), "");
    expect(await prepare("--mode", "delegate")).toMatchObject({ code: 2, body: null });
  });
});

describe("verify de subagentes", () => {
  const task = (changes: object = {}) => ({
    taskId: "tarea-1",
    childThreadId: CHILD,
    childRunId: "turno-1",
    status: "completed",
    workState: "result_available",
    hasPendingChildRuns: false,
    providerInstanceId: "codex",
    model: "demo-fast",
    executedModel: "demo-fast",
    options: [{ id: "reasoningEffort", value: "medium" }],
    hasPendingQuestion: false,
    pendingApproval: null,
    summary: "Corrió otro-modelo",
    ...changes,
  });
  const started = task({ status: "starting", workState: "working", executedModel: null });
  const read = (thread: object = {}, turn: object = {}, rest: object = {}) => ({
    thread: {
      threadId: CHILD, runtimeMode: "auto-accept-edits", parentThreadId: PARENT, worktreePath: null, ...thread,
    },
    recentRuns: [{
      runId: "turno-1", ordinal: 1, status: "completed", providerInstanceId: "codex",
      model: "demo-fast", executedModel: "demo-fast", startedAt: "2026-01-01T00:00:00Z", ...turn,
    }],
    ...rest,
  });

  async function verify(
    request: object,
    files: { launch?: object | undefined; status?: object | undefined; thread?: object | undefined },
  ) {
    const extra = [];
    for (const [name, value] of Object.entries(files)) if (value) extra.push(`--${name}`, await write(value));
    return cli("verify", "--request", await write(request), "--log", log, ...extra);
  }
  const delegated = async (...extra: string[]) => (await prepare("--mode", "delegate", ...extra)).body;

  test("registra la asociación al enviar y verifica al terminar", async () => {
    const request = await delegated();
    const sent = await verify(request, { launch: started });
    expect(sent).toMatchObject({ code: 3, body: { status: "unverified", childState: "starting" } });
    const done = await verify(request, { launch: started, status: task(), thread: read() });
    expect(done).toMatchObject({
      code: 0,
      body: { status: "verified", childState: "result-available", alreadyLogged: false },
    });
    expect((await readLog())[1]).toMatchObject({
      mode: "delegate", workId: HISTORICAL_ID, requestId: request.arguments.clientRequestId,
      orchestratorThreadId: PARENT, threadId: CHILD, childTaskId: "tarea-1", runId: "turno-1",
    });
  });

  test("un aviso repetido queda señalado, también tras un reinicio", async () => {
    const request = await delegated();
    await verify(request, { launch: task(), thread: read() });
    expect((await verify(request, { launch: task(), thread: read() })).body.alreadyLogged).toBe(true);
  });

  test("una continuación conserva el hilo con otra tarea y otro turno", async () => {
    const request = await delegated();
    await verify(request, { launch: task(), thread: read() });
    const next = { taskId: "tarea-2", childRunId: "turno-2" };
    const second = await verify(request, { launch: task(next), thread: read({}, { runId: "turno-2", ordinal: 2 }) });
    expect(second.body).toMatchObject({ status: "verified", childTaskId: "tarea-2", alreadyLogged: false });
    const other = { ...next, childThreadId: "hilo-ajeno" };
    const moved = await verify(request, { launch: task(other), thread: read({ threadId: "hilo-ajeno" }, { runId: "turno-2" }) });
    expect(moved).toMatchObject({ code: 3, body: { status: "mismatch" } });
    expect(moved.body.reason).toContain(CHILD);
  });

  test.each<[string, object, object | undefined]>([
    ["sin lectura del hilo", {}, undefined],
    ["sin modelo efectivo", { executedModel: null }, read({}, { executedModel: null })],
    ["sin permisos", {}, read({ runtimeMode: undefined })],
    ["sin orquestador", {}, read({ parentThreadId: null })],
    ["sin checkout", {}, read({ worktreePath: undefined })],
    ["sin opciones", { options: undefined }, read()],
    ["sin el turno", {}, read({}, { runId: "turno-0" })],
    ["sin IDs", { childThreadId: null, childRunId: null }, read()],
  ])("dato ausente: %s da unverified", async (_name, launch, thread) => {
    const result = await verify(await delegated(), { launch: task(launch), thread });
    expect(result).toMatchObject({ code: 3, body: { status: "unverified" } });
  });

  test.each<[string, object, object]>([
    ["instancia", { providerInstanceId: "claudeAgent" }, read()],
    ["modelo", { model: "otro" }, read()],
    ["opciones", { options: [{ id: "reasoningEffort", value: "low" }] }, read()],
    ["modelo efectivo", { executedModel: "otro" }, read({}, { executedModel: "otro" })],
    ["modelo efectivo contradictorio", { executedModel: "otro" }, read()],
    ["permisos", {}, read({ runtimeMode: "full-access" })],
    ["orquestador", {}, read({ parentThreadId: "otro" })],
    ["checkout", {}, read({ worktreePath: "/otro" })],
    ["hilo", {}, read({ threadId: "otro" })],
  ])("divergencia de %s da mismatch", async (_name, launch, thread) => {
    const result = await verify(await delegated(), { launch: task(launch), thread });
    expect(result).toMatchObject({ code: 3, body: { status: "mismatch" } });
  });

  test("comprueba el checkout confirmado", async () => {
    const fresh = await delegated("--checkout", "new-worktree");
    expect((await verify(fresh, { launch: task(), thread: read() })).body.status).toBe("mismatch");
    log = join(dir, randomUUID(), "registro.jsonl");
    expect((await verify(fresh, { launch: task(), thread: read({ worktreePath: "/nuevo" }) })).body.status).toBe("verified");
    const existing = await delegated("--checkout", worktree, "--attempt", "2");
    expect((await verify(existing, { launch: task(), thread: read() })).body.status).toBe("mismatch");
  });

  test.each<[string, object]>([
    ["starting", { status: "starting" }],
    ["working", { status: "running" }],
    ["working", { workState: "waiting_for_children" }],
    ["question", { status: "running", hasPendingQuestion: true }],
    ["approval", { status: "running", pendingApproval: { requestId: "p-1" } }],
    ["failed", { status: "failed" }],
    ["cancelled", { status: "cancelled" }],
    ["interrupted", { status: "interrupted" }],
    ["result-available", {}],
  ])("distingue el estado %s", async (state, changes) => {
    // La respuesta al envío llega antes: el estado vigente es el de --status.
    const { body } = await verify(await delegated(), { launch: started, status: task(changes) });
    expect(body.childState).toBe(state);
  });

  test("una solicitud que solo aparece en la lectura del hilo no se confunde con trabajo en curso", async () => {
    const request = await delegated();
    const pending = read({ pendingRequestCount: 1 }, { status: "running", completedAt: null });
    const early = await verify(request, { launch: started, status: task({ status: "running" }), thread: pending });
    expect(early.body.childState).toBe("waiting");
    const finished = await verify(request, { launch: started, status: task(), thread: pending });
    expect(finished.body.childState).toBe("result-available");
  });

  test("rechaza el estado de otra tarea", async () => {
    const { body } = await verify(await delegated(), { launch: started, status: task({ taskId: "otra" }) });
    expect(body.status).toBe("mismatch");
  });

  test("un envío rechazado por T3 no crea asociación ni libera la reserva", async () => {
    const request = await delegated();
    expect((await verify(request, { launch: { code: "runtime_mode_escalation_denied" } })).code).toBe(2);
    expect(await readLog()).toHaveLength(1);
    expect((await prepare("--mode", "delegate")).code).toBe(3);
  });

  test("recupera una respuesta perdida solo si el hilo recibió el requestId", async () => {
    const request = await delegated();
    const id = request.arguments.clientRequestId;
    const withItem = (type: string) => read({}, {}, { items: [{ type, text: `Solicitud ${id}` }] });
    const unproven = await verify(request, { thread: withItem("assistant_message") });
    expect(unproven).toMatchObject({ code: 2, body: null });
    expect(await readLog()).toHaveLength(1);

    const found = await verify(request, { thread: withItem("user_message") });
    // delegate_task no confirmó las opciones: hay asociación, pero no verificación.
    expect(found).toMatchObject({ code: 3, body: { status: "unverified", threadId: CHILD, runId: "turno-1" } });
    const { body } = await prepare("--mode", "delegate");
    expect(body.previousDispatches).toMatchObject([{ status: "prepared" }, { status: "unverified", threadId: CHILD }]);
  });

  test("un subagente nativo sin turnos legibles queda unverified", async () => {
    const args = [...(await inputs({ inventory: await inventory({ runtimeMode: "auto-accept-edits" }) })), "--mode", "native"];
    const { body: proposal } = await cli("decide", ...args);
    const { body: request } = await cli("request", ...args, "--log", log, "--confirm", proposal.requestId);
    expect(request.tool).toBe("native-subagent");
    const thread = { ...read({ providerInstanceId: "codex", model: "demo-fast" }), recentRuns: [] };
    const result = await verify(request, { launch: { childThreadId: CHILD }, thread });
    expect(result).toMatchObject({ code: 3, body: { status: "unverified", executedModel: null } });
    const other = { ...thread, thread: { ...thread.thread, model: "otro" } };
    expect((await verify(request, { launch: { childThreadId: CHILD }, thread: other })).body.status).toBe("mismatch");
    expect((await verify(request, { launch: {} })).code).toBe(2);
  });

  test("lee una solicitud de hilo guardada antes del cambio", async () => {
    const request = {
      project: "demo", policyVersion: "p-1", tool: "t3_thread_launch",
      arguments: {
        title: "T", clientRequestId: "t3r-1", modelSelection: { instanceId: "codex", model: "demo-fast" },
        runtimeMode: "auto-accept-edits",
      },
      expectedExecutedModels: ["demo-fast"],
    };
    const launch = { threadId: CHILD, runId: "turno-1", modelSelection: { instanceId: "codex", model: "demo-fast" } };
    const { code, body } = await verify(request, { launch, thread: read({ parentThreadId: null, worktreePath: "/wt" }) });
    expect(code).toBe(0);
    expect(body).toMatchObject({ mode: "thread", workId: "t3r-1", requestId: "t3r-1" });
  });
});

describe("cuota", () => {
  async function quota(remainingPercent: number) {
    const now = Date.now();
    return ["--quota", await write({
      schemaVersion: 1,
      groups: [{
        id: "a", measuredAt: new Date(now - 1000).toISOString(), complete: true, exhausted: false,
        windows: [{ id: "corta", remainingPercent, resetsAt: new Date(now + 3_600_000).toISOString() }],
      }],
      routes: [{ route: "codex-rapido", groups: ["a"] }],
    })];
  }

  test("otro porcentaje conserva los identificadores y el bloqueo entre modos", async () => {
    const args = await inputs();
    for (const remaining of [90, 15]) {
      expect((await cli("decide", ...args, ...(await quota(remaining)))).body.requestId).toBe(HISTORICAL_ID);
    }
    const sent = await cli("request", ...args, ...(await quota(15)), "--log", log, "--confirm", HISTORICAL_ID);
    expect(sent.code).toBe(0);

    const delegate = [...args, "--mode", "delegate"];
    const plain = await cli("decide", ...delegate);
    const proposal = await cli("decide", ...delegate, ...(await quota(60)));
    expect(proposal.body.requestId).toBe(plain.body.requestId);
    const repeated = await cli("request", ...delegate, ...(await quota(5)), "--log", log, "--confirm", proposal.body.requestId);
    expect(repeated).toMatchObject({ code: 3, body: { status: "needs-review", previousDispatches: [{ status: "prepared" }] } });
    expect(await readLog()).toHaveLength(1);
  });

  test("con cuota tampoco se superan los permisos del orquestador", async () => {
    const args = await inputs({ inventory: await inventory({ runtimeMode: "approval-required" }) });
    const { code, body } = await cli("decide", ...args, ...(await quota(90)), "--mode", "delegate");
    expect(code).toBe(3);
    expect(body.reason).toContain("supera el del orquestador");
  });
});
