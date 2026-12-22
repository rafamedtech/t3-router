import * as z from "zod";
import { InputError } from "../files.ts";
import type { DispatchRequest, ExecutionMode } from "../schema.ts";

const optionsSchema = z.array(z.object({ id: z.string(), value: z.union([z.string(), z.boolean()]) }));

/** Parte de la respuesta de `t3_thread_launch` que usa el enrutador. */
export const launchResponseSchema = z.object({
  threadId: z.string(),
  runId: z.string(),
  modelSelection: z.object({ instanceId: z.string(), model: z.string(), options: optionsSchema.optional() }),
});

/** Parte común de las respuestas de `delegate_task` y `task_status`. T3 puede omitir IDs y modelo efectivo. */
export const taskResponseSchema = z.object({
  taskId: z.string().min(1),
  childThreadId: z.string().nullish(),
  childRunId: z.string().nullish(),
  status: z.string(),
  workState: z.string().nullish(),
  hasPendingChildRuns: z.boolean().nullish(),
  hasPendingQuestion: z.boolean().nullish(),
  pendingApproval: z.object({}).nullish(),
  providerInstanceId: z.string().nullish(),
  model: z.string().nullish(),
  executedModel: z.string().nullish(),
  options: optionsSchema.nullish(),
});

/** Identificadores que devolvió la herramienta nativa. Al menos uno, sin suponer el otro. */
export const nativeResponseSchema = z
  .object({ agentId: z.string().min(1).nullish(), childThreadId: z.string().min(1).nullish() })
  .refine(({ agentId, childThreadId }) => agentId || childThreadId, { error: "indica agentId o childThreadId" });

/** Parte de la respuesta de `t3_thread_read` que usa el enrutador. */
export const threadResponseSchema = z.object({
  thread: z.object({
    threadId: z.string(),
    runtimeMode: z.string().nullish(),
    providerInstanceId: z.string().nullish(),
    model: z.string().nullish(),
    parentThreadId: z.string().nullish(),
    /** `null` es el checkout principal del proyecto. */
    worktreePath: z.string().nullish(),
    pendingRequestCount: z.number().nullish(),
  }),
  recentRuns: z.array(
    z.object({
      runId: z.string(),
      ordinal: z.number().nullish(),
      status: z.string(),
      providerInstanceId: z.string(),
      model: z.string(),
      executedModel: z.string().nullish(),
      startedAt: z.string().nullish(),
      completedAt: z.string().nullish(),
    }),
  ),
  items: z.array(z.object({ type: z.string(), text: z.string().nullish() })).optional(),
});
type ThreadRead = z.infer<typeof threadResponseSchema>;
type TaskResponse = z.infer<typeof taskResponseSchema>;

const finalStates = ["result-available", "failed", "cancelled", "interrupted"] as const;
export type ChildState = (typeof finalStates)[number] | "starting" | "working" | "waiting" | "question" | "approval";
export const isFinal = (state: unknown): boolean => finalStates.some((final) => final === state);

/** Respuesta al envío, sin importar el mecanismo. `null` es un dato que T3 no dio. */
export interface Launched {
  threadId: string | null;
  runId: string | null;
  childTaskId: string | null;
  selection: { instance: string | null; model: string | null; options: z.infer<typeof optionsSchema> | null } | null;
  task: TaskResponse | null;
}

export const fromThreadLaunch = (launch: z.infer<typeof launchResponseSchema>): Launched => ({
  threadId: launch.threadId,
  runId: launch.runId,
  childTaskId: null,
  selection: {
    instance: launch.modelSelection.instanceId,
    model: launch.modelSelection.model,
    options: launch.modelSelection.options ?? null,
  },
  task: null,
});

export const fromTask = (task: TaskResponse): Launched => ({
  threadId: task.childThreadId ?? null,
  runId: task.childRunId ?? null,
  childTaskId: task.taskId,
  selection: { instance: task.providerInstanceId ?? null, model: task.model ?? null, options: task.options ?? null },
  task,
});

export const fromNative = (native: z.infer<typeof nativeResponseSchema>): Launched => ({
  threadId: native.childThreadId ?? null,
  runId: null,
  childTaskId: native.agentId ?? null,
  selection: null,
  task: null,
});

/**
 * Recupera un envío cuya respuesta se perdió. Solo lo acepta si un mensaje recibido por el hilo contiene
 * el identificador confirmado: el título o el texto del informe no prueban de qué solicitud es.
 */
export function recoverLaunch(request: DispatchRequest, read: ThreadRead): Launched {
  const { clientRequestId } = request.arguments;
  if (!read.items?.some(({ type, text }) => type === "user_message" && text?.includes(clientRequestId))) {
    throw new InputError(
      "La lectura no prueba que el hilo sea de esta solicitud: falta un mensaje recibido con el requestId. " +
        "Léelo con afterPosition: -1. No repitas el envío.",
    );
  }
  return {
    threadId: read.thread.threadId,
    runId: read.recentRuns.find(({ ordinal }) => ordinal === 1)?.runId ?? null,
    childTaskId: null,
    selection: null,
    task: null,
  };
}

export interface Verification {
  /** Solo `verified` significa que corrió el modelo confirmado. No indica que la tarea esté bien hecha. */
  status: "verified" | "unverified" | "mismatch";
  reason: string;
  project: string;
  taskId: string;
  policyVersion: string;
  mode: ExecutionMode;
  requestId: string;
  workId: string;
  orchestratorThreadId: string | null;
  threadId: string | null;
  childTaskId: string | null;
  runId: string | null;
  instance: string;
  model: string;
  executedModel: string | null;
  /** Estado del ejecutor, independiente de `status`. */
  childState: ChildState | null;
  runStatus: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

const modes = { t3_thread_launch: "thread", delegate_task: "delegate", "native-subagent": "native" } as const;

function stateOf(status: string): ChildState | null {
  switch (status) {
    case "queued":
    case "preparing":
    case "starting":
      return "starting";
    case "running":
      return "working";
    case "waiting":
      return "waiting";
    case "completed":
      return "result-available";
    case "failed":
    case "cancelled":
    case "interrupted":
      return status;
    default:
      return null;
  }
}

function childState(task: TaskResponse | null, read: ThreadRead | null, runStatus: string | undefined) {
  // La lectura cuenta las solicitudes pendientes, pero no dice si son preguntas o aprobaciones.
  const requested = Boolean(read?.thread.pendingRequestCount);
  if (!task) {
    const state = runStatus === undefined ? null : stateOf(runStatus);
    return requested && !isFinal(state) ? "waiting" : state;
  }
  if (task.pendingApproval) return "approval";
  if (task.hasPendingQuestion) return "question";
  const state = stateOf(task.status);
  // El estado de la tarea puede ser anterior a la solicitud que ya muestra el hilo.
  if (requested && !isFinal(state)) return "waiting";
  const busy = task.hasPendingChildRuns || (task.workState && task.workState !== "result_available");
  return isFinal(state) && busy ? "working" : state;
}

/** Contrasta lo confirmado con lo que informa T3. Un dato ausente nunca da `verified`. */
export function verifyDispatch(
  request: DispatchRequest,
  launch: Launched,
  read: ThreadRead | null,
  latest: TaskResponse | null = null,
): Verification {
  const wanted =
    request.tool === "delegate_task"
      ? {
          instance: request.arguments.target.providerInstanceId,
          model: request.arguments.target.model,
          options: request.arguments.target.options,
        }
      : {
          instance: request.arguments.modelSelection.instanceId,
          model: request.arguments.modelSelection.model,
          options: request.arguments.modelSelection.options ?? {},
        };
  const { runtimeMode, clientRequestId } = request.arguments;
  const task = latest ?? launch.task;
  const threadId = launch.threadId ?? latest?.childThreadId ?? null;
  const runId = launch.runId ?? latest?.childRunId ?? null;
  const run = runId === null ? undefined : read?.recentRuns.find((entry) => entry.runId === runId);
  // `task_status` describe el último turno: solo vale si es el que se comprueba.
  const taskModel = task && runId !== null && task.childRunId === runId ? task.executedModel : null;
  const executedModel = run?.executedModel ?? taskModel ?? null;

  const result = (status: Verification["status"], reason: string): Verification => ({
    status,
    reason,
    project: request.project,
    taskId: request.arguments.title,
    policyVersion: request.policyVersion,
    mode: modes[request.tool],
    requestId: clientRequestId,
    workId: request.workId ?? clientRequestId,
    orchestratorThreadId: request.orchestratorThreadId ?? null,
    threadId,
    childTaskId: launch.childTaskId,
    runId,
    instance: wanted.instance,
    model: wanted.model,
    executedModel,
    childState: childState(task, read, run?.status),
    runStatus: run?.status ?? task?.status ?? null,
    startedAt: run?.startedAt ?? null,
    completedAt: run?.completedAt ?? null,
  });
  const missing: string[] = [];

  if (latest && latest.taskId !== launch.childTaskId) return result("mismatch", "El estado corresponde a otra tarea.");
  if (latest?.childThreadId && launch.threadId && latest.childThreadId !== launch.threadId) {
    return result("mismatch", "El estado corresponde a otro hilo.");
  }

  const sources = [
    ["la respuesta al envío", launch.selection],
    ["el estado de la tarea", latest && fromTask(latest).selection],
    ["el hilo", request.tool === "native-subagent" && read
      ? { instance: read.thread.providerInstanceId ?? null, model: read.thread.model ?? null, options: null }
      : null],
    ["el turno", run ? { instance: run.providerInstanceId, model: run.model, options: null } : null],
  ] as const;
  for (const [source, selection] of sources) {
    if (!selection) continue;
    for (const [name, expected, actual] of [
      ["la instancia", wanted.instance, selection.instance],
      ["el modelo", wanted.model, selection.model],
    ] as const) {
      if (actual !== null && actual !== expected) {
        return result("mismatch", `Se pidió ${name} ${expected} y ${source} indica ${actual}.`);
      }
    }
    for (const [id, value] of Object.entries(selection.options ? wanted.options : {})) {
      const applied = selection.options?.find((option) => option.id === id)?.value;
      if (applied !== value) return result("mismatch", `Se pidió ${id}=${value} y T3 aplicó ${applied ?? "ninguno"}.`);
    }
  }
  if (!run && (!launch.selection?.instance || !launch.selection.model)) missing.push("la ruta aplicada");
  if (Object.keys(wanted.options).length > 0 && !launch.selection?.options && !latest?.options) {
    missing.push("las opciones aplicadas");
  }

  if (read) {
    const { thread } = read;
    if (threadId !== null && thread.threadId !== threadId) {
      return result("mismatch", "La lectura corresponde a otro hilo.");
    }
    if (threadId === null) missing.push("el ID del hilo ejecutor");
    if (thread.runtimeMode && thread.runtimeMode !== runtimeMode) {
      return result("mismatch", `Se pidió el permiso ${runtimeMode} y el hilo tiene ${thread.runtimeMode}.`);
    }
    if (!thread.runtimeMode) missing.push("los permisos del hilo");

    if (request.tool !== "t3_thread_launch") {
      if (thread.parentThreadId && thread.parentThreadId !== request.orchestratorThreadId) {
        return result("mismatch", "El hilo ejecutor pertenece a otro orquestador.");
      }
      if (!thread.parentThreadId) missing.push("el orquestador del hilo");
    }
    const checkout = request.checkout ?? { type: "current" };
    // Las solicitudes de hilo con el checkout actual no fijaban la carpeta: la skill podía cambiarla.
    if (request.tool !== "t3_thread_launch" || checkout.type !== "current") {
      const { worktreePath } = thread;
      if (worktreePath === undefined || (checkout.type === "new-worktree" && worktreePath === null && !run?.startedAt)) {
        missing.push("el checkout del hilo");
      } else if (
        checkout.type === "new-worktree"
          ? worktreePath === null
          : worktreePath !== (checkout.type === "current" ? null : checkout.path)
      ) {
        return result("mismatch", `El hilo trabaja en otro checkout: ${worktreePath ?? "el principal del proyecto"}.`);
      }
    }
    if (!run) missing.push("el turno en la lectura");
  } else {
    missing.push("la lectura del hilo (permisos y turno)");
  }

  if (run?.executedModel && taskModel && run.executedModel !== taskModel) {
    return result("mismatch", `El turno informa ${run.executedModel} y la tarea, ${taskModel}.`);
  }
  if (executedModel === null) {
    missing.push("el modelo efectivo");
  } else if (!request.expectedExecutedModels.includes(executedModel)) {
    return result("mismatch", `Se esperaba ${request.expectedExecutedModels.join(" o ")} y corrió ${executedModel}.`);
  }
  return missing.length > 0
    ? result("unverified", `Falta evidencia: ${missing.join(", ")}.`)
    : result("verified", "El modelo efectivo coincide con la ruta confirmada.");
}
