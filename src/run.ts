import { isAbsolute } from "node:path";
import { parseArgs } from "node:util";
import { dispatchProfile, reconcile, recordOutcome, reserveDispatch, type PendingOutcome } from "./adapters/dispatch-log.ts";
import { readInventory } from "./adapters/provider-inventory.ts";
import { readQuota } from "./adapters/quota.ts";
import { buildDispatchRequest, executionProblem, type Execution } from "./adapters/t3-dispatch.ts";
import {
  fromNative,
  fromTask,
  fromThreadLaunch,
  launchResponseSchema,
  nativeResponseSchema,
  recoverLaunch,
  taskResponseSchema,
  threadResponseSchema,
  verifyDispatch,
  type Launched,
} from "./adapters/t3-verify.ts";
import { readTask } from "./adapters/task-context.ts";
import { appendJsonLine, InputError, readJson, readText, realDirectory } from "./files.ts";
import { management, resolveConfig } from "./global.ts";
import { decide } from "./policy.ts";
import { dispatchRequestSchema, executionModeSchema, outcomeSchema, type Config, type DispatchRequest } from "./schema.ts";

export const HELP = `t3-router — propone un agente/modelo para una tarea de T3 Code

El CLI nunca crea hilos ni subagentes, usa la red ni escribe en el gestor de tareas. init escribe el registro de proyectos. request, verify y outcome usan --log. El agente que
recibe la orden llama a las herramientas de T3 con lo que el CLI prepara y comprueba.

Uso:
  t3-router init <directorio> | projects | config show | extensions | doctor
  t3-router decide  --task <ficha.json> --plan <plan.md> --inventory <inv.json> [--quota <cuotas.json>]
  t3-router request --task <ficha.json> --plan <plan.md> --inventory <inv.json> --confirm <requestId>
                    --log <registro.jsonl> [--quota <cuotas.json>]
  t3-router verify  --request <request.json> --launch <launch.json> [--status <task.json>]
                    [--thread <thread.json>] [--log <registro.jsonl>]
  t3-router verify  --request <request.json> --thread <thread.json> [--log <registro.jsonl>]
  t3-router outcome --work <workId> --result <resultado.json> --log <registro.jsonl> [--replace]
  t3-router --dry-run --fixture <ficha.json>

Comandos:
  extensions  Lee las instrucciones Markdown de usuario y proyecto en orden. Salida privada.
  decide     Propone una ruta para el plan y da el requestId que la identifica.
             Incluye la confianza en la selección y una alternativa compatible, si existe.
  request    Tras la orden de implementar, reserva el envío en el registro y prepara los argumentos de la
             herramienta del modo elegido. Se detiene si el plan, la ruta, los permisos, el modo o el
             checkout ya no son los confirmados, o si el registro ya tiene ese trabajo en cualquier modo.
  verify     Compara lo pedido con las respuestas de T3. Sin --launch recupera un envío cuya respuesta se
             perdió, si la lectura del hilo contiene el requestId. Con --log, outcomePending indica que el
             trabajo terminó y falta su cierre.
  outcome    Cierra un trabajo reservado: agrega su resultado al registro. No libera la reserva. Repetir el
             mismo cierre no agrega nada. El archivo solo admite result, criteriaTotal, criteriaFirstPass,
             corrections, userInterventions y cause.
  --dry-run  Decisión de muestra, sin plan ni inventario.

Opciones:
  --config <ruta>     Archivo completo. Sin esta opción se resuelve la configuración local o registrada.
  --inventory <ruta>  Respuesta de orchestrator_capabilities. Se puede repetir.
  --quota <ruta>      Lectura de cuotas, solo en decide y request. Desempata las reglas con quotaTieBreak y
                      detiene la propuesta si la ruta elegida está agotada. Usa una lectura nueva en cada uno.
  --route <id>        Ruta elegida a mano, en lugar de la que propone la política.
  --mode <modo>       thread (hilo independiente), delegate (subagente con delegate_task) o native (subagente
                      del proveedor). Por defecto, executionMode de la configuración o thread.
  --checkout <dónde>  current (el del orquestador, por defecto), new-worktree (solo delegate) o la ruta
                      absoluta del worktree donde ya trabaja el orquestador.
  --attempt <n>       Intento, para repetir a propósito un envío que falló (por defecto: 1).
  --status <ruta>     Respuesta de task_status, solo en modo delegate.
  --log <ruta>        Registro local de envíos (JSONL), sin valor por defecto. Guarda la clasificación de la
                      tarea, la ruta y el resultado, nunca el plan, títulos ni conversaciones. Es obligatorio
                      en request, que lo lee y agrega su reserva, y en outcome. verify agrega su resultado.
  --work <workId>     Trabajo que se cierra: workId de request o verify. Si request no lo trae, su
                      clientRequestId.
  --result <ruta>     Resultado del trabajo, en JSON.
  --replace           Corrige un cierre anterior distinto: agrega otra línea y vale la última.
  -h, --help          Muestra esta ayuda.

Códigos de salida:
  0  ruta propuesta, solicitud preparada, modelo verificado o cierre registrado
  2  argumentos o archivos inválidos
  3  hay que detenerse: requiere revisión, confirmación o verificación
`;

export interface Output {
  stdout(text: string): void;
  stderr(text: string): void;
}

function parse(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        "dry-run": { type: "boolean", default: false },
        fixture: { type: "string" },
        task: { type: "string" },
        plan: { type: "string" },
        inventory: { type: "string", multiple: true, default: [] },
        quota: { type: "string" },
        config: { type: "string" },
        route: { type: "string" },
        mode: { type: "string" },
        checkout: { type: "string", default: "current" },
        attempt: { type: "string", default: "1" },
        confirm: { type: "string" },
        request: { type: "string" },
        launch: { type: "string" },
        status: { type: "string" },
        thread: { type: "string" },
        log: { type: "string" },
        work: { type: "string" },
        result: { type: "string" },
        replace: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    throw new InputError((error as Error).message);
  }
}
type Options = ReturnType<typeof parse>["values"];
type Command = (options: Options, output: Output) => Promise<{ ok: boolean; body: object }>;

function required(
  options: Options,
  name: "fixture" | "task" | "plan" | "confirm" | "request" | "launch" | "log" | "work" | "result",
): string {
  const value = options[name];
  if (!value) throw new InputError(`Falta --${name}. Consulta --help.`);
  return value;
}

const readConfig = (options: Options) => resolveConfig(options.config);

function readExecution(options: Options, config: Config): Execution {
  const mode = executionModeSchema.safeParse(options.mode ?? config.executionMode);
  if (!mode.success) throw new InputError("--mode debe ser thread, delegate o native.");
  const { checkout } = options;
  if (checkout === "current" || checkout === "new-worktree") return { mode: mode.data, checkout: { type: checkout } };
  if (!isAbsolute(checkout)) throw new InputError("--checkout debe ser current, new-worktree o una ruta absoluta.");
  return { mode: mode.data, checkout: { type: "existing-worktree", path: checkout } };
}

/** T3 informa la ruta real del worktree: con un enlace simbólico, verify vería otro checkout. */
async function resolveCheckout(execution: Execution): Promise<Execution> {
  const { checkout } = execution;
  if (checkout.type !== "existing-worktree") return execution;
  return { ...execution, checkout: { ...checkout, path: await realDirectory(checkout.path, "el worktree de --checkout") } };
}

const checkoutNotes = {
  current: "Comparte archivos con el orquestador: no los edites mientras trabaja el ejecutor.",
  "existing-worktree": "Comparte ese worktree con el orquestador: no lo edites mientras trabaja el ejecutor.",
  "new-worktree": "Parte del commit actual: no incluye los cambios locales sin commit.",
} as const;

async function dryRun(options: Options) {
  const task = await readTask(required(options, "fixture"));
  const config = await readConfig(options);
  const decision = decide(task, config);
  const execution = readExecution(options, config);
  return {
    ok: decision.status === "proposed",
    body: { mode: "dry-run", dispatched: false, project: config.project, taskId: task.id, ...decision, execution },
  };
}

/** Evalúa la ruta con el estado actual. `decide` y `request` comparten este paso para que una confirmación vieja no sirva. */
async function propose(options: Options) {
  const taskPath = required(options, "task");
  const planPath = required(options, "plan");
  if (options.inventory.length === 0) throw new InputError("Falta --inventory. Consulta --help.");
  const attempt = Number(options.attempt);
  if (!Number.isInteger(attempt) || attempt < 1) throw new InputError("--attempt debe ser un entero desde 1.");

  const config = await readConfig(options);
  const task = await readTask(taskPath);
  const plan = await readText(planPath, "el plan");
  if (plan.trim() === "") throw new InputError(`El plan está vacío (${planPath}).`);
  const execution = await resolveCheckout(readExecution(options, config));
  const inventory = await readInventory(options.inventory);
  const quota = options.quota === undefined ? undefined : await readQuota(options.quota);

  const input = options.route ? { ...task, manualRoute: options.route } : task;
  const decision = decide(input, config, inventory.unavailability, quota);
  const find = (id: string | undefined) => config.routes.find((route) => route.id === id);
  const route = find(decision.route?.id);
  const problem = route ? executionProblem(execution, route, config.runtimeMode, inventory) : null;
  const request =
    route && problem === null
      ? buildDispatchRequest(task, config, route, plan, attempt, execution, inventory.orchestrator.parentThreadId)
      : null;
  const profile =
    route && request ? dispatchProfile(task, config, route, input.manualRoute !== undefined, attempt) : null;
  const alternative = find(decision.alternative?.id);
  const alternativeFits =
    alternative !== undefined && executionProblem(execution, alternative, config.runtimeMode, inventory) === null;
  const manual = find(input.manualRoute);
  const manualExhausted = manual !== undefined && quota?.(manual) === 0;
  // Sin selección manual ni incertidumbre, solo `onMissingModel` o la cuota detienen la política y ofrecen otra ruta.
  const stopped =
    decision.route === null && (manualExhausted || (input.manualRoute === undefined && !input.uncertain));
  const reason = `El modo ${execution.mode} no puede cumplir la ruta ${route?.id}: ${problem}.`;
  return {
    request,
    profile,
    execution,
    body: {
      project: config.project,
      taskId: task.id,
      ...decision,
      ...(stopped && { alternative: alternativeFits ? decision.alternative : null }),
      ...(problem !== null && {
        status: "needs-review" as const,
        route: null,
        reason,
        confidence: "low" as const,
        confidenceReason: reason,
        alternative: alternativeFits ? decision.alternative : null,
      }),
      execution: { ...execution, checkoutNote: checkoutNotes[execution.checkout.type] },
      runtimeMode: config.runtimeMode,
      requestId: request?.arguments.clientRequestId ?? null,
    },
  };
}

async function decideCommand(options: Options) {
  const { request, body } = await propose(options);
  return { ok: request !== null, body };
}

function pendingNotice(pending: PendingOutcome[]): string {
  const listed = pending.slice(0, 5).map(({ taskId, workId }) => `${taskId ?? "sin tarea"} (${workId})`);
  const rest = pending.length - listed.length;
  return (
    `Trabajos terminados de este proyecto sin cierre: ${pending.length}. ${listed.join(", ")}` +
    `${rest > 0 ? ` y ${rest} más` : ""}. Regístralos con outcome solo si tienes evidencia de su resultado.\n`
  );
}

async function requestCommand(options: Options, output: Output) {
  const confirmed = required(options, "confirm");
  const log = required(options, "log");
  const { request, profile, execution, body } = await propose(options);
  if (request && profile && request.arguments.clientRequestId === confirmed) {
    // T3 no garantiza devolver el hilo anterior si se repite el identificador horas después.
    const { previous, pending } = await reserveDispatch(log, request, execution.mode, profile, output.stderr);
    if (previous.length === 0) {
      if (pending.length > 0) output.stderr(pendingNotice(pending));
      return { ok: true, body: request };
    }
    // Un cierre lo escribe el orquestador: no prueba que T3 respondiera.
    const answered = previous.some(({ status }) => status !== "prepared" && status !== "closed");
    return {
      ok: false,
      body: {
        ...body,
        status: "needs-review",
        reason:
          (answered
            ? "El registro ya tiene un envío de este trabajo: no se abre otro. Revisa el envío anterior. "
            : "Este trabajo ya se preparó y no hay respuesta registrada: pudo llegar a T3. Busca el ejecutor y " +
              "regístralo con verify; sin evidencia, no lo repitas. ") +
          "Para repetirlo a propósito, ejecuta decide y request con --attempt 2, que da un requestId nuevo.",
        route: null,
        alternative: body.route,
        previousDispatches: previous,
      },
    };
  }
  return {
    ok: false,
    body: {
      ...body,
      status: "needs-review",
      confidence: "low",
      confidenceReason: "La confirmación no corresponde a la propuesta actual.",
      reason: `La propuesta actual no es la confirmada: cambió el plan, la ruta, los permisos, el modo, el checkout o el intento. ${body.reason}`,
      route: null,
      alternative: body.route ?? body.alternative,
    },
  };
}

async function readLaunch(request: DispatchRequest, path: string): Promise<Launched> {
  switch (request.tool) {
    case "t3_thread_launch":
      return fromThreadLaunch(await readJson(path, launchResponseSchema, "la respuesta de t3_thread_launch"));
    case "delegate_task":
      return fromTask(await readJson(path, taskResponseSchema, "la respuesta de delegate_task"));
    case "native-subagent":
      return fromNative(await readJson(path, nativeResponseSchema, "la respuesta del subagente nativo"));
  }
}

async function verifyCommand(options: Options, output: Output) {
  const request = await readJson(required(options, "request"), dispatchRequestSchema, "la solicitud");
  if (options.status && (request.tool !== "delegate_task" || !options.launch)) {
    throw new InputError("--status necesita --launch y una solicitud de delegate_task.");
  }
  const thread = options.thread
    ? await readJson(options.thread, threadResponseSchema, "la respuesta de t3_thread_read")
    : null;
  const launch =
    thread && !options.launch ? recoverLaunch(request, thread) : await readLaunch(request, required(options, "launch"));
  const status = options.status
    ? await readJson(options.status, taskResponseSchema, "la respuesta de task_status")
    : null;
  const verification = verifyDispatch(request, launch, thread, status);
  if (!options.log) return { ok: verification.status === "verified", body: verification };

  // El registro no oculta el resultado: el ejecutor ya existe y hay que informar su estado.
  let body: typeof verification = verification;
  let outcomePending = false;
  try {
    ({ verification: body, outcomePending } = await reconcile(options.log, verification, output.stderr));
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    output.stderr(`${error.message}\n`);
  }
  try {
    await appendJsonLine(options.log, { loggedAt: new Date().toISOString(), ...body });
  } catch (error) {
    output.stderr(`No se pudo escribir el registro (${options.log}): ${(error as NodeJS.ErrnoException).code}\n`);
  }
  return { ok: body.status === "verified", body: { ...body, ...(outcomePending && { outcomePending }) } };
}

async function outcomeCommand(options: Options, output: Output) {
  const workId = required(options, "work");
  const log = required(options, "log");
  const outcome = await readJson(required(options, "result"), outcomeSchema, "el resultado");
  const record = await recordOutcome(log, workId, outcome, options.replace, output.stderr);
  switch (record.status) {
    case "closed":
      return { ok: true, body: { ...record, workId, ...outcome } };
    case "no-reservation":
      return {
        ok: false,
        body: { status: "needs-review", workId, reason: "El registro no tiene una reserva de ese workId: no se escribió nada." },
      };
    case "conflict":
      return {
        ok: false,
        body: {
          status: "needs-review",
          workId,
          reason: "Ese trabajo ya tiene un cierre distinto: no se escribió nada. Para corregirlo, repite con --replace.",
          previousOutcome: record.previousOutcome,
        },
      };
  }
}

const commands = new Map<string, Command>([
  ["decide", decideCommand],
  ["request", requestCommand],
  ["verify", verifyCommand],
  ["outcome", outcomeCommand],
]);

export async function run(argv: string[], output: Output): Promise<number> {
  try {
    const { values: options, positionals } = parse(argv);
    if (options.help) {
      output.stdout(HELP);
      return 0;
    }
    const quotaAllowed = !options["dry-run"] && positionals.length === 1 && ["decide", "request"].includes(positionals[0] ?? "");
    if (options.quota !== undefined && !quotaAllowed) throw new InputError("--quota solo se admite en decide y request.");
    if (["init", "config", "doctor", "projects", "extensions"].includes(argv[0] ?? "")) {
      output.stdout(JSON.stringify(await management(argv), null, 2) + "\n");
      return 0;
    }
    const command = options["dry-run"]
      ? positionals.length === 0 && dryRun
      : positionals.length === 1 && commands.get(positionals[0] as string);
    if (!command) throw new InputError("Indica un comando: decide, request, verify, outcome o --dry-run. Consulta --help.");

    const { ok, body } = await command(options, output);
    output.stdout(`${JSON.stringify(body, null, 2)}\n`);
    return ok ? 0 : 3;
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    output.stderr(`${error.message}\n`);
    return 2;
  }
}
