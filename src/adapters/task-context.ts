import { readJson } from "../files.ts";
import { taskSchema, type Task } from "../schema.ts";

/** Lee la ficha mínima de la tarea. Quien la prepara (persona o integración) no incluye contenido privado. */
export const readTask = (path: string): Promise<Task> => readJson(path, taskSchema, "la ficha");
