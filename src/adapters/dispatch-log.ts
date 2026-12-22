import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import * as z from "zod";
import { appendJsonLine, InputError } from "../files.ts";
import type { DispatchRequest } from "../schema.ts";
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
});
type Entry = z.infer<typeof entrySchema>;

export type PreviousDispatch = Pick<Entry, "threadId" | "status" | "loggedAt" | "mode" | "childTaskId" | "runId">;

type Warn = (text: string) => void;

/**
 * Busca en el registro local las líneas del mismo trabajo, en el orden en que se registraron y sin
 * importar el modo. Antes de los subagentes `requestId` era el identificador del trabajo.
 * Un registro que aún no existe no tiene envíos. Una línea corrupta se salta y se avisa por `warn`,
 * sin repetir su contenido.
 */
async function findEntries(path: string, workId: string, warn: Warn): Promise<Entry[]> {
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
    if ((entry.data.workId ?? entry.data.requestId) === workId) found.push(entry.data);
  }
  return found;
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
 * Devuelve los envíos anteriores del mismo trabajo; solo una lista vacía permite enviar.
 * Si dos procesos reservan a la vez, gana la primera línea escrita.
 */
export async function reserveDispatch(
  path: string,
  request: DispatchRequest,
  mode: string,
  warn: Warn,
): Promise<PreviousDispatch[]> {
  const requestId = request.arguments.clientRequestId;
  const workId = request.workId ?? requestId;
  const previous = await findEntries(path, workId, warn);
  if (previous.length > 0) return previous.map(summarize);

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
    });
  } catch (error) {
    throw new InputError(
      `No se pudo reservar el envío en el registro (${path}): ${(error as NodeJS.ErrnoException).code}`,
    );
  }
  const [first, ...rest] = await findEntries(path, workId, () => {});
  return first?.reservationId === reservationId
    ? []
    : [first, ...rest].flatMap((entry) => (entry && entry.reservationId !== reservationId ? [summarize(entry)] : []));
}

/**
 * Contrasta una verificación con lo ya registrado: un trabajo tiene un solo hilo ejecutor, también en
 * los turnos posteriores. `alreadyLogged` indica que ese turno ya se registró con un estado final.
 */
export async function reconcile(
  path: string,
  verification: Verification,
  warn: Warn,
): Promise<Verification & { alreadyLogged: boolean }> {
  const { threadId, childTaskId, runId } = verification;
  const entries = await findEntries(path, verification.workId, warn);
  const alreadyLogged = entries.some(
    (entry) =>
      isFinal(entry.childState) &&
      (runId === null
        ? childTaskId !== null && entry.childTaskId === childTaskId
        : entry.runId === runId && entry.threadId === threadId),
  );
  const owner = entries.find((entry) => entry.threadId !== null)?.threadId;
  if (threadId !== null && owner && owner !== threadId) {
    return {
      ...verification,
      status: "mismatch",
      reason: `El registro asocia este trabajo al hilo ${owner} y la respuesta es de otro.`,
      alreadyLogged,
    };
  }
  return { ...verification, alreadyLogged };
}
