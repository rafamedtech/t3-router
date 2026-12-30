import * as z from "zod";

export const levelSchema = z.enum(["low", "medium", "high"]);
export type Level = z.infer<typeof levelSchema>;

/** De menos a más permisos: el orden sirve para compararlos. */
export const runtimeModeSchema = z.enum(["approval-required", "auto-accept-edits", "auto", "full-access"]);
export type RuntimeMode = z.infer<typeof runtimeModeSchema>;

/**
 * Mecanismo que ejecuta el plan. No influye en la elección del modelo.
 * - `thread`: hilo independiente con `t3_thread_launch`.
 * - `delegate`: subagente gestionado por T3 con `delegate_task`.
 * - `native`: subagente del propio proveedor. T3 no informa su modelo efectivo.
 */
export const executionModeSchema = z.enum(["thread", "delegate", "native"]);
export type ExecutionMode = z.infer<typeof executionModeSchema>;

const checkoutSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("current") }),
  z.strictObject({ type: z.literal("existing-worktree"), path: z.string().min(1) }),
  z.strictObject({ type: z.literal("new-worktree") }),
]);
export type Checkout = z.infer<typeof checkoutSchema>;

const id = z.string().min(1);

/** Opciones del modelo en T3 Code, por ejemplo `{ "effort": "high" }`. */
const modelOptionsSchema = z.record(id, z.union([z.string(), z.boolean()]));

/** Metadatos mínimos de una tarea. `strictObject` rechaza cualquier campo extra (contenido, clientes, historial). */
export const taskSchema = z.strictObject({
  id,
  kind: id,
  complexity: levelSchema,
  risk: levelSchema,
  requiredCapabilities: z.array(id),
  uncertain: z.boolean().default(false),
  manualRoute: id.optional(),
});
export type Task = z.infer<typeof taskSchema>;

const tierSchema = z.enum(["economy", "standard", "advanced"]);

export const routeSchema = z.strictObject({
  id,
  instance: id,
  tier: tierSchema.optional(),
  model: id,
  options: modelOptionsSchema.optional(),
  /** Nombres que T3 puede informar como modelo efectivo. Por defecto, solo `model`. */
  executedModels: z.array(id).min(1).optional(),
  enabled: z.boolean(),
  capabilities: z.array(id),
  maxRisk: levelSchema,
});
export type Route = z.infer<typeof routeSchema>;

const ruleSchema = z.strictObject({
  id,
  when: z
    .strictObject({
      risk: z.array(levelSchema).min(1).optional(),
      kinds: z.array(id).min(1).optional(),
      complexity: z.array(levelSchema).min(1).optional(),
    })
    .refine((when) => when.kinds || when.complexity || when.risk, {
      error: "indica kinds, complexity o risk",
    }),
  route: id.optional(),
  tier: tierSchema.optional(),
  /** Con `--quota`, ordena las rutas compatibles del nivel por margen de cuota. Si falta, no se compara. */
  quotaTieBreak: z.boolean().optional(),
  reason: id,
}).refine(({ route, tier }) => (route === undefined) !== (tier === undefined), {
  error: "indica exactamente uno de route o tier",
}).refine(({ quotaTieBreak, tier }) => quotaTieBreak === undefined || tier !== undefined, {
  path: ["quotaTieBreak"],
  error: "solo se admite en reglas con tier",
});

export const configSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    policyVersion: id,
    project: id,
    /** Permisos del hilo nuevo. T3 no permite superar los del hilo que lo crea. */
    runtimeMode: runtimeModeSchema,
    /** Si falta, se conserva el modo histórico. `--mode` lo cambia para un envío. */
    executionMode: executionModeSchema.default("thread"),
    /**
     * Qué hacer si el inventario no trae el modelo de la primera ruta elegible de una regla. Si falta, igual que
     * `fallback`. Sin `default` de Zod: la configuración que la omite se serializa como antes.
     */
    onMissingModel: z.enum(["fallback", "needs-review"]).optional(),
    defaultRoute: id,
    routes: z.array(routeSchema).min(1),
    rules: z.array(ruleSchema),
  })
  .superRefine((config, ctx) => {
    const routeIds = new Set<string>();
    config.routes.forEach((route, index) => {
      if (routeIds.has(route.id)) {
        ctx.addIssue({ code: "custom", path: ["routes", index, "id"], message: `ruta duplicada: ${route.id}` });
      }
      routeIds.add(route.id);
    });
    if (!routeIds.has(config.defaultRoute)) {
      ctx.addIssue({ code: "custom", path: ["defaultRoute"], message: `ruta inexistente: ${config.defaultRoute}` });
    }
    config.rules.forEach((rule, index) => {
      if (rule.tier && !config.routes.some((route) => route.tier === rule.tier)) {
        ctx.addIssue({ code: "custom", path: ["rules", index, "tier"], message: "nivel sin rutas" });
      }
      if (rule.route && !routeIds.has(rule.route)) {
        ctx.addIssue({ code: "custom", path: ["rules", index, "route"], message: `ruta inexistente: ${rule.route}` });
      }
    });
  });
export type Config = z.infer<typeof configSchema>;

const requestBase = {
  project: id,
  policyVersion: id,
  /**
   * Identifica el trabajo sin importar el modo ni el checkout. Si falta, es igual a `clientRequestId`,
   * como en todas las solicitudes anteriores a los subagentes.
   */
  workId: id.optional(),
  /** Si falta, el checkout del orquestador, como en las solicitudes anteriores. */
  checkout: checkoutSchema.optional(),
  /** Hilo que preparó la solicitud, si el inventario lo informa. */
  orchestratorThreadId: id.optional(),
  expectedExecutedModels: z.array(id).min(1),
};

/** Argumentos de `t3_thread_launch`, sin `message`: el agente agrega el plan confirmado. */
const threadRequestSchema = z.strictObject({
  ...requestBase,
  tool: z.literal("t3_thread_launch"),
  arguments: z.strictObject({
    title: id,
    clientRequestId: id,
    modelSelection: z.strictObject({ instanceId: id, model: id, options: modelOptionsSchema.optional() }),
    runtimeMode: runtimeModeSchema,
    workspaceStrategy: z.strictObject({ type: z.literal("existing_worktree"), worktreePath: id }).optional(),
  }),
});

/** Argumentos de `delegate_task`, sin `task`: el agente agrega el plan confirmado. */
const delegateRequestSchema = z.strictObject({
  ...requestBase,
  orchestratorThreadId: id,
  tool: z.literal("delegate_task"),
  arguments: z.strictObject({
    title: id,
    clientRequestId: id,
    role: z.literal("implementation"),
    mode: z.literal("async"),
    isolation: z.enum(["shared", "worktree"]),
    /** `options` siempre va: si falta, T3 aplica las del orquestador. */
    target: z.strictObject({ providerInstanceId: id, model: id, options: modelOptionsSchema }),
    runtimeMode: runtimeModeSchema,
  }),
});

/** Lo que debe cumplir el subagente nativo. Cada proveedor tiene su herramienta, así que no son sus argumentos. */
const nativeRequestSchema = z.strictObject({
  ...requestBase,
  orchestratorThreadId: id,
  tool: z.literal("native-subagent"),
  arguments: z.strictObject({
    title: id,
    clientRequestId: id,
    modelSelection: z.strictObject({ instanceId: id, model: id, options: modelOptionsSchema.optional() }),
    runtimeMode: runtimeModeSchema,
  }),
});

export const dispatchRequestSchema = z.discriminatedUnion("tool", [
  threadRequestSchema,
  delegateRequestSchema,
  nativeRequestSchema,
]);
export type DispatchRequest = z.infer<typeof dispatchRequestSchema>;

/** El mensaje de Zod cita el nombre del campo sobrante, que aquí puede ser un dato privado. */
const quotaObject = <T extends z.core.$ZodLooseShape>(shape: T) =>
  z.strictObject(shape, { error: ({ code }) => (code === "unrecognized_keys" ? "hay campos no admitidos" : undefined) });

const instant = z.iso.datetime({ offset: true });

const quotaGroupSchema = quotaObject({
  id,
  /** Hora en que se midió el dato, no la de su exportación. */
  measuredAt: instant,
  /** `false` si falta alguna ventana o puede aplicarse otro límite que no se pudo identificar. */
  complete: z.boolean(),
  /** El proveedor declara alcanzado el límite, sea cual sea el porcentaje. */
  exhausted: z.boolean(),
  windows: z.array(quotaObject({ id, remainingPercent: z.number().min(0).max(100), resetsAt: instant })),
});

/**
 * Lectura de cuotas para `--quota`. Cada grupo es un saldo; las rutas que lo comparten lo citan por su ID.
 * Una ruta sin asociación no tiene lectura: nunca se deduce de su instancia o modelo.
 */
export const quotaSnapshotSchema = quotaObject({
  schemaVersion: z.literal(1),
  groups: z.array(quotaGroupSchema),
  routes: z.array(quotaObject({ route: id, groups: z.array(id).min(1) })),
}).superRefine(({ groups, routes }, ctx) => {
  const groupIds = new Set<string>();
  groups.forEach((group, index) => {
    if (groupIds.has(group.id)) ctx.addIssue({ code: "custom", path: ["groups", index, "id"], message: "grupo duplicado" });
    groupIds.add(group.id);
    // Dos lecturas de la misma ventana se contradicen: tomar la menor podría inventar un agotamiento.
    const windowIds = new Set<string>();
    group.windows.forEach((window, position) => {
      if (windowIds.has(window.id)) {
        ctx.addIssue({ code: "custom", path: ["groups", index, "windows", position, "id"], message: "ventana duplicada" });
      }
      windowIds.add(window.id);
    });
  });
  const routeIds = new Set<string>();
  routes.forEach((entry, index) => {
    if (routeIds.has(entry.route)) ctx.addIssue({ code: "custom", path: ["routes", index, "route"], message: "ruta duplicada" });
    routeIds.add(entry.route);
    entry.groups.forEach((group, position) => {
      if (!groupIds.has(group)) {
        ctx.addIssue({ code: "custom", path: ["routes", index, "groups", position], message: "grupo inexistente" });
      }
    });
  });
});
export type QuotaSnapshot = z.infer<typeof quotaSnapshotSchema>;

const count = z.int().nonnegative();

/** Resultado de un trabajo, según el orquestador. Sin campos de texto libre: se copia entero al registro. */
export const outcomeSchema = z
  .strictObject({
    /** `accepted-after-takeover`: lo terminó el orquestador u otro. */
    result: z.enum(["accepted", "accepted-after-takeover", "rejected", "abandoned"]),
    criteriaTotal: count,
    /** Criterios que el orquestador comprobó como cumplidos en la primera entrega declarada terminada. */
    criteriaFirstPass: count,
    /** Turnos pedidos al ejecutor para corregir. Responder a una pregunta suya no cuenta. */
    corrections: count,
    /** Mensajes del usuario para corregir o desbloquear. La orden inicial y la aceptación no cuentan. */
    userInterventions: count,
    /** Causa principal si hubo correcciones o no se aceptó. */
    cause: z.enum(["none", "executor", "plan", "environment", "scope-change"]),
  })
  .refine(({ criteriaTotal, criteriaFirstPass }) => criteriaFirstPass <= criteriaTotal, {
    path: ["criteriaFirstPass"],
    error: "no puede superar criteriaTotal",
  })
  .refine(({ cause, corrections, result }) => cause !== "none" || (corrections === 0 && result === "accepted"), {
    path: ["cause"],
    error: "indica una causa: hubo correcciones o el resultado no es accepted",
  });
export type Outcome = z.infer<typeof outcomeSchema>;
