import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import * as z from "zod";
import { appendJsonLine, InputError } from "../files.ts";
import type { Config, DispatchRequest, Level, Outcome, Route, Task } from "../schema.ts";
import { isFinal, type Verification } from "./t3-verify.ts";

/**
 * Campos de una línea del registro que sirven para reconocer un envío anterior.
 * Las líneas anteriores a los subagentes solo traen los cuatro obligatorios.
 */
const entrySchema = z.object({
  requestId: z.string(),
  threadId: z.string().nullable(),
  status: z.string(),
  loggedAt: z.string(),
  workId: z.string().optional(),
  mode: z.string().optional(),
  childTaskId: z.string().nullish(),
  runId: z.string().nullish(),
  childState: z.string().nullish(),
  reservationId: z.string().optional(),
  // Un valor inesperado en lo que sigue no descarta la línea: perderla liberaría un trabajo ya enviado.
  project: z.string().optional().catch(undefined),
  taskId: z.string().optional().catch(undefined),
  kind: z.string().optional().catch(undefined),
  result: z.unknown().optional(),
  criteriaTotal: z.unknown().optional(),
  criteriaFirstPass: z.unknown().optional(),
  corrections: z.unknown().optional(),
  userInterventions: z.unknown().optional(),
  cause: z.unknown().optional(),
});
type Entry = z.infer<typeof entrySchema>;

export type PreviousDispatch = Pick<Entry, "threadId" | "status" | "loggedAt" | "mode" | "childTaskId" | "runId">;

/** Tipos de tarea que se guardan aunque la configuración no los nombre. */
const genericKinds = ["bugfix", "feature", "refactor", "docs", "test", "migration", "config"];

/** Clasificación de la tarea y ruta pedida, para comparar después con el resultado. */
export interface DispatchProfile {
  kind: string;
  complexity: Level;
  risk: Level;
  instance: string;
  model: string;
  options: NonNullable<Route["options"]>;
  routeId: string;
  tier?: NonNullable<Route["tier"]>;
  /** La ruta se eligió a mano. */
  manual: boolean;
  attempt: number;
}

/** `kind` es texto de quien prepara la ficha: solo se guarda si es un valor conocido. */
export function dispatchProfile(
  task: Task,
  config: Config,
  route: Route,
  manual: boolean,
  attempt: number,
): DispatchProfile {
  const known = [...genericKinds, ...config.rules.flatMap(({ when }) => when.kinds ?? [])];
  return {
    kind: known.includes(task.kind) ? task.kind : "other",
    complexity: task.complexity,
    risk: task.risk,
    instance: route.instance,
    model: route.model,
    options: route.options ?? {},
    routeId: route.id,
    ...(route.tier && { tier: route.tier }),
    manual,
    attempt,
  };
}

/** Trabajo con un estado final y sin cierre. */
export interface PendingOutcome {
  taskId: string | null;
  workId: string;
}

type Warn = (text: string) => void;

/** Antes de los subagentes `requestId` era el identificador del trabajo. */
const workOf = (entry: Pick<Entry, "workId" | "requestId">) => entry.workId ?? entry.requestId;

/** Un trabajo tiene un solo hilo ejecutor: el primero que se registró. */
const ownerOf = (entries: Pick<Entry, "threadId">[]) => entries.find(({ threadId }) => threadId !== null)?.threadId;

/**
 * Lee las líneas del registro local, en el orden en que se registraron.
 * Un registro que aún no existe no tiene envíos. Una línea corrupta se salta y se avisa por `warn`,
 * sin repetir su contenido.
 */
async function readEntries(path: string, warn: Warn): Promise<Entry[]> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return [];
    throw new InputError(`No se pudo leer el registro (${path}): ${code}`);
  }

  const found: Entry[] = [];
  for (const [index, line] of text.split("\n").entries()) {
    if (line.trim() === "") continue;
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      json = undefined;
    }
    const entry = entrySchema.safeParse(json);
    if (!entry.success) {
      warn(`Registro (${path}): se salta la línea ${index + 1}, no es una entrada válida.\n`);
      continue;
    }
    found.push(entry.data);
  }
  return found;
}

/** Líneas del mismo trabajo, sin importar el modo. */
async function findEntries(path: string, workId: string, warn: Warn): Promise<Entry[]> {
  return (await readEntries(path, warn)).filter((entry) => workOf(entry) === workId);
}

/**
 * Indica si a un trabajo terminado le falta el cierre. Las reservas sin clasificación son anteriores a los
 * cierres y no cuentan. Vale el último estado conocido del ejecutor: una corrección en curso lo reabre.
 */
function awaitsOutcome(entries: Pick<Entry, "status" | "kind" | "threadId" | "childState">[]): boolean {
  if (!entries.some(({ status, kind }) => status === "prepared" && kind !== undefined)) return false;
  if (entries.some(({ status }) => status === "closed")) return false;
  const owner = ownerOf(entries);
  const known = entries.filter(({ childState, threadId }) => childState && (threadId === null || threadId === owner));
  return isFinal(known.at(-1)?.childState);
}

function pendingOutcomes(entries: Entry[], project: string): PendingOutcome[] {
  return [...Map.groupBy(entries, workOf)].flatMap(([workId, work]) => {
    const reservation = work.find(({ status }) => status === "prepared");
    if (reservation?.project !== project || !awaitsOutcome(work)) return [];
    return [{ taskId: reservation.taskId ?? null, workId }];
  });
}

const summarize = ({ threadId, status, loggedAt, mode, childTaskId, runId }: Entry): PreviousDispatch => ({
  threadId,
  status,
  loggedAt,
  ...(mode !== undefined && { mode }),
  ...(childTaskId && { childTaskId }),
  ...(runId && { runId }),
});

/**
 * Reserva el envío antes de entregarlo: si la respuesta de T3 se pierde, la reserva impide repetirlo.
 * `previous` trae los envíos anteriores del mismo trabajo; solo una lista vacía permite enviar.
 * `pending` trae los trabajos terminados del proyecto que siguen sin cierre. Es solo informativo.
 * Si dos procesos reservan a la vez, gana la primera línea escrita.
 */
export async function reserveDispatch(
  path: string,
  request: DispatchRequest,
  mode: string,
  profile: DispatchProfile,
  warn: Warn,
): Promise<{ previous: PreviousDispatch[]; pending: PendingOutcome[] }> {
  const requestId = request.arguments.clientRequestId;
  const workId = request.workId ?? requestId;
  const previous = await findEntries(path, workId, warn);
  if (previous.length > 0) return { previous: previous.map(summarize), pending: [] };

  const reservationId = randomUUID();
  try {
    await appendJsonLine(path, {
      loggedAt: new Date().toISOString(),
      status: "prepared",
      reservationId,
      project: request.project,
      taskId: request.arguments.title,
      policyVersion: request.policyVersion,
      mode,
      requestId,
      workId,
      orchestratorThreadId: request.orchestratorThreadId ?? null,
      threadId: null,
      ...profile,
    });
  } catch (error) {
    throw new InputError(
      `No se pudo reservar el envío en el registro (${path}): ${(error as NodeJS.ErrnoException).code}`,
    );
  }
  const entries = await readEntries(path, () => {});
  const work = entries.filter((entry) => workOf(entry) === workId);
  return work[0]?.reservationId === reservationId
    ? { previous: [], pending: pendingOutcomes(entries, request.project) }
    : { previous: work.filter((entry) => entry.reservationId !== reservationId).map(summarize), pending: [] };
}

export type OutcomeRecord =
  | { status: "no-reservation" }
  | { status: "conflict"; previousOutcome: Record<keyof Outcome, unknown> }
  | { status: "closed"; recorded: boolean; project: string | null; taskId: string | null; requestId: string };

/**
 * Agrega el cierre de un trabajo reservado. Nunca reescribe el registro ni toca la reserva: el trabajo
 * sigue bloqueado. Repetir el cierre vigente no agrega nada y cambiarlo exige `replace`.
 */
export async function recordOutcome(
  path: string,
  workId: string,
  outcome: Outcome,
  replace: boolean,
  warn: Warn,
): Promise<OutcomeRecord> {
  const entries = await findEntries(path, workId, warn);
  const reservation = entries.find(({ status }) => status === "prepared");
  if (!reservation) return { status: "no-reservation" };
  const { project = null, taskId = null, requestId } = reservation;
  const closed = { status: "closed", project, taskId, requestId } as const;

  const last = entries.findLast(({ status }) => status === "closed");
  if (last) {
    const { result, criteriaTotal, criteriaFirstPass, corrections, userInterventions, cause } = last;
    const previousOutcome = { result, criteriaTotal, criteriaFirstPass, corrections, userInterventions, cause };
    const same = (Object.keys(previousOutcome) as (keyof Outcome)[]).every(
      (key) => previousOutcome[key] === outcome[key],
    );
    if (same) return { ...closed, recorded: false };
    if (!replace) return { status: "conflict", previousOutcome };
  }
  try {
    await appendJsonLine(path, { loggedAt: new Date().toISOString(), ...closed, workId, threadId: null, ...outcome });
  } catch (error) {
    throw new InputError(`No se pudo escribir el cierre en el registro (${path}): ${(error as NodeJS.ErrnoException).code}`);
  }
  return { ...closed, recorded: true };
}

/**
 * Contrasta una verificación con lo ya registrado: un trabajo tiene un solo hilo ejecutor, también en
 * los turnos posteriores. `alreadyLogged` indica que ese turno ya se registró con un estado final.
 * `outcomePending` va aparte porque solo se muestra: no forma parte de la línea del registro.
 */
export async function reconcile(
  path: string,
  verification: Verification,
  warn: Warn,
): Promise<{ verification: Verification & { alreadyLogged: boolean }; outcomePending: boolean }> {
  const { threadId, childTaskId, runId } = verification;
  const entries = await findEntries(path, verification.workId, warn);
  const outcomePending = awaitsOutcome([...entries, { ...verification, kind: undefined }]);
  // Un cierre no es un turno ni aporta un hilo.
  const dispatches = entries.filter(({ status }) => status !== "closed");
  const alreadyLogged = dispatches.some(
    (entry) =>
      isFinal(entry.childState) &&
      (runId === null
        ? childTaskId !== null && entry.childTaskId === childTaskId
        : entry.runId === runId && entry.threadId === threadId),
  );
  const owner = ownerOf(dispatches);
  if (threadId !== null && owner && owner !== threadId) {
    const reason = `El registro asocia este trabajo al hilo ${owner} y la respuesta es de otro.`;
    return { verification: { ...verification, status: "mismatch", reason, alreadyLogged }, outcomePending };
  }
  return { verification: { ...verification, alreadyLogged }, outcomePending };
}
