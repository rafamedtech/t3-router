import { createHash } from "node:crypto";
import {
  runtimeModeSchema,
  type Checkout,
  type Config,
  type DispatchRequest,
  type ExecutionMode,
  type Route,
  type Task,
} from "../schema.ts";
import type { Inventory } from "./provider-inventory.ts";

export interface Execution {
  mode: ExecutionMode;
  checkout: Checkout;
}

const digest = (value: unknown) =>
  `t3r-${createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32)}`;

const sortedOptions = (options: Route["options"]) =>
  Object.entries(options ?? {}).sort(([a], [b]) => (a < b ? -1 : 1));

/**
 * Motivo por el que el mecanismo elegido no puede cumplir la ruta, o `null` si puede.
 * Va después de la política: un mecanismo incompatible detiene el envío y nunca cambia el modelo.
 */
export function executionProblem(
  { mode, checkout }: Execution,
  route: Pick<Route, "instance" | "model" | "options">,
  runtimeMode: Config["runtimeMode"],
  { orchestrator, providers }: Inventory,
): string | null {
  if (mode !== "delegate" && checkout.type === "new-worktree") return "solo delegate prepara un worktree nuevo";
  if (mode === "thread") return null;

  const { parentThreadId, inheritedProviderInstanceId, inheritedModel, inheritedOptions } = orchestrator;
  if (!parentThreadId || !inheritedProviderInstanceId || !orchestrator.runtimeMode) {
    return "el inventario no trae parentThreadId, inheritedProviderInstanceId y runtimeMode del orquestador";
  }

  if (mode === "native") {
    if (route.instance !== inheritedProviderInstanceId || route.model !== inheritedModel) {
      return "un subagente nativo solo puede garantizar la instancia y el modelo del orquestador";
    }
    const inherited = Object.fromEntries((inheritedOptions ?? []).map(({ id, value }) => [id, value]));
    if (!inheritedOptions || JSON.stringify(sortedOptions(inherited)) !== JSON.stringify(sortedOptions(route.options))) {
      return "un subagente nativo hereda las opciones del orquestador y no son las de la ruta";
    }
    return runtimeMode === orchestrator.runtimeMode
      ? null
      : `un subagente nativo hereda el permiso ${orchestrator.runtimeMode}, no ${runtimeMode}`;
  }

  const permissions = runtimeModeSchema.options;
  if (permissions.indexOf(runtimeMode) > permissions.indexOf(orchestrator.runtimeMode)) {
    return `el permiso ${runtimeMode} supera el del orquestador (${orchestrator.runtimeMode})`;
  }
  const entries = providers.filter((provider) => provider.providerInstanceId === route.instance);
  if (entries.some(({ runtimeModes }) => runtimeModes && !runtimeModes.includes(runtimeMode))) {
    return `${route.instance} no admite el permiso ${runtimeMode}`;
  }
  if (
    route.instance !== inheritedProviderInstanceId &&
    !entries.some((entry) => entry.canRunCrossProviderChildTask === true)
  ) {
    return `el inventario no confirma que ${route.instance} admita tareas de otro proveedor`;
  }
  const known = entries.flatMap(({ models }) => models).find(({ id, options }) => id === route.model && options);
  for (const [id, value] of Object.entries(route.options ?? {})) {
    if (known?.options && !known.options.some((option) => option.id === id && option.values.includes(value))) {
      return `${route.model} no admite la opción ${id} con ese valor`;
    }
  }
  return null;
}

/**
 * Prepara el envío. `workId` cubre el plan completo, la ruta (con los modelos efectivos que `verify`
 * acepta), los permisos y el intento: T3 devuelve el hilo anterior sin error si se repite un
 * identificador con otro modelo. El identificador que se confirma cubre además el modo y el checkout,
 * salvo en un hilo con el checkout actual, que conserva el identificador histórico.
 */
export function buildDispatchRequest(
  task: Task,
  config: Config,
  route: Route,
  plan: string,
  attempt: number,
  { mode, checkout }: Execution,
  orchestratorThreadId: string | undefined,
): DispatchRequest {
  const { instance, model, options } = route;
  const { runtimeMode } = config;
  const expectedExecutedModels = route.executedModels ?? [model];
  const workId = digest([
    config.project,
    task.id,
    plan,
    instance,
    model,
    sortedOptions(options),
    expectedExecutedModels.toSorted(),
    runtimeMode,
    attempt,
  ]);
  const historical = mode === "thread" && checkout.type === "current";
  const clientRequestId = historical ? workId : digest([workId, mode, checkout]);
  const base = {
    project: config.project,
    policyVersion: config.policyVersion,
    ...(!historical && { workId, checkout }),
    expectedExecutedModels,
  };
  const modelSelection = { instanceId: instance, model, ...(options && { options }) };

  if (mode === "thread") {
    return {
      ...base,
      ...(orchestratorThreadId && { orchestratorThreadId }),
      tool: "t3_thread_launch",
      arguments: {
        title: task.id,
        clientRequestId,
        modelSelection,
        runtimeMode,
        ...(checkout.type === "existing-worktree" && {
          workspaceStrategy: { type: "existing_worktree", worktreePath: checkout.path },
        }),
      },
    };
  }
  if (!orchestratorThreadId) throw new Error("executionProblem debe exigir el hilo orquestador.");
  if (mode === "native") {
    return {
      ...base,
      orchestratorThreadId,
      tool: "native-subagent",
      arguments: { title: task.id, clientRequestId, modelSelection, runtimeMode },
    };
  }
  return {
    ...base,
    orchestratorThreadId,
    tool: "delegate_task",
    arguments: {
      title: task.id,
      clientRequestId,
      role: "implementation",
      mode: "async",
      isolation: checkout.type === "new-worktree" ? "worktree" : "shared",
      target: { providerInstanceId: instance, model, options: options ?? {} },
      runtimeMode,
    },
  };
}
