import { appendFile, mkdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname } from "node:path";
import * as z from "zod";

/** Error esperable por entrada del usuario: se muestra sin stack. */
export class InputError extends Error {}

export async function readText(path: string, label: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    throw new InputError(`No se pudo leer ${label} (${path}): ${(error as NodeJS.ErrnoException).code}`);
  }
}

export async function readJson<T extends z.ZodType>(path: string, schema: T, label: string): Promise<z.infer<T>> {
  const text = await readText(path, label);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new InputError(`No es JSON válido: ${label} (${path})`);
  }
  const result = schema.safeParse(json);
  if (!result.success) {
    throw new InputError(`Contenido no válido: ${label} (${path})\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}

/** Ruta real de una carpeta, sin enlaces simbólicos ni barra final. */
export async function realDirectory(path: string, label: string): Promise<string> {
  try {
    const real = await realpath(path);
    if ((await stat(real)).isDirectory()) return real;
  } catch (error) {
    throw new InputError(`No se pudo leer ${label} (${path}): ${(error as NodeJS.ErrnoException).code}`);
  }
  throw new InputError(`No es una carpeta: ${label} (${path})`);
}

/** Agrega una línea JSON. Crea la carpeta si falta. */
export async function appendJsonLine(path: string, value: object): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify(value)}\n`);
}
