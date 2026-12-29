import * as z from "zod";
import { readJson } from "../files.ts";
import type { Incompatibility, Unavailability } from "../policy.ts";
import { runtimeModeSchema } from "../schema.ts";

const optionValue = z.union([z.string(), z.boolean()]);

/** Parte de la respuesta de `orchestrator_capabilities` que usa el enrutador. */
const capabilitiesSchema = z.object({
  parentThreadId: z.string().min(1).optional(),
  inheritedProviderInstanceId: z.string().optional(),
  inheritedModel: z.string().optional(),
  inheritedOptions: z.array(z.object({ id: z.string(), value: optionValue })).optional(),
  runtimeMode: runtimeModeSchema.optional(),
  providers: z.array(
    z.object({
      providerInstanceId: z.string(),
      canRunChildTask: z.boolean(),
      canRunCrossProviderChildTask: z.boolean().optional(),
      runtimeModes: z.array(z.string()).optional(),
      constraints: z.array(z.string()).default([]),
      models: z.array(
        z.object({
          id: z.string(),
          options: z.array(z.object({ id: z.string(), values: z.array(optionValue) })).optional(),
        }),
      ),
    }),
  ),
});
type Capabilities = z.infer<typeof capabilitiesSchema>;

export interface Inventory {
  unavailability: Unavailability;
  /** Datos del hilo que consultó el inventario. Cada uno falta si T3 o la copia no lo trae. */
  orchestrator: Omit<Capabilities, "providers">;
  providers: Capabilities["providers"];
}

/**
 * Combina varias respuestas porque la lista normal es corta y `search` devuelve las demás.
 * Un modelo que no aparece en ninguna se trata como no disponible.
 */
export async function readInventory(paths: readonly string[]): Promise<Inventory> {
  const files = await Promise.all(paths.map((path) => readJson(path, capabilitiesSchema, "el inventario")));
  const providers = files.flatMap((file) => file.providers);
  const { providers: _, ...orchestrator } = files.find((file) => file.parentThreadId) ?? { providers: [] };

  const problem = (cause: Incompatibility["cause"], message: string): Incompatibility => ({ cause, message });
  const unavailability: Unavailability = ({ instance, model }) => {
    const entries = providers.filter((provider) => provider.providerInstanceId === instance);
    if (entries.length === 0) return problem("instance", `usa una instancia que no está en el inventario: ${instance}`);
    const blocked = entries.find((entry) => !entry.canRunChildTask);
    if (blocked) {
      return problem("instance", `usa una instancia no disponible: ${[instance, ...blocked.constraints].join(". ")}`);
    }
    return entries.some((entry) => entry.models.some(({ id }) => id === model))
      ? null
      : problem("missing-model", `usa un modelo que no está en el inventario: ${model}`);
  };
  return { unavailability, orchestrator, providers };
}
