import { describe, expect, test } from "vitest";
import { decide, type PolicyConfig, type Unavailability } from "../src/policy.ts";
import type { Route, Task } from "../src/schema.ts";

const route = (id: string, extra: Partial<Route> = {}): Route => ({
  id,
  instance: `${id}-instancia`,
  model: `${id}-modelo`,
  enabled: true,
  capabilities: ["repo-read"],
  maxRisk: "high",
  ...extra,
});

const task = (extra: Partial<Task> = {}): Task => ({
  id: "T-1",
  kind: "bugfix",
  complexity: "low",
  risk: "low",
  requiredCapabilities: ["repo-read"],
  uncertain: false,
  ...extra,
});

function policy(routes: Route[], input: Task) {
  const config: PolicyConfig = {
    schemaVersion: 1,
    policyVersion: "test",
    project: "demo",
    runtimeMode: "auto-accept-edits",
    defaultRoute: "base",
    routes,
    rules: [{ id: "bugs", when: { kinds: ["bugfix"] }, route: "regla", reason: "Es un bug." }],
  };
  return decide(input, config);
}

test("la regla del proyecto gana a la ruta por defecto", () => {
  const routes = [route("base"), route("regla")];
  expect(policy(routes, task()).route?.id).toBe("regla");
  expect(policy(routes, task({ kind: "docs" })).route?.id).toBe("base");
});

test("una selección manual válida gana a la regla, incluso si la tarea es incierta", () => {
  const decision = policy([route("base"), route("regla")], task({ manualRoute: "base", uncertain: true }));
  expect(decision).toMatchObject({ status: "proposed", route: { id: "base" } });
});

test.each([
  ["inexistente", []],
  ["deshabilitada", [route("manual", { enabled: false })]],
  ["sin capacidades", [route("manual", { capabilities: [] })]],
  ["con riesgo insuficiente", [route("manual", { maxRisk: "low" })]],
])("una selección manual %s pide revisión y no se sustituye", (_name, extra) => {
  const decision = policy([route("base"), route("regla"), ...extra], task({ manualRoute: "manual", risk: "medium" }));
  expect(decision).toMatchObject({ status: "needs-review", route: null, alternative: { id: "regla" } });
});

test("descarta una regla incompatible y explica el motivo", () => {
  const decision = policy([route("base"), route("regla", { enabled: false })], task());
  expect(decision.route?.id).toBe("base");
  expect(decision.reason).toContain("Se descartó regla (bugs): está deshabilitada.");
});

test("sin rutas compatibles pide revisión sin alternativa", () => {
  const decision = policy([route("base"), route("regla")], task({ requiredCapabilities: ["task-read"] }));
  expect(decision).toMatchObject({ status: "needs-review", route: null, alternative: null });
});

test("una tarea incierta nunca aparece como propuesta", () => {
  expect(policy([route("base"), route("regla")], task({ uncertain: true }))).toMatchObject({
    status: "needs-review",
    route: null,
  });
});

const tiers: PolicyConfig = {
  schemaVersion: 1,
  policyVersion: "test",
  project: "demo",
  runtimeMode: "auto",
  defaultRoute: "base",
  routes: [
    route("base", { tier: "standard" }),
    route("uno", { tier: "advanced" }),
    route("dos", { tier: "advanced" }),
  ],
  rules: [{ id: "riesgo", when: { risk: ["high"] }, tier: "advanced", reason: "Riesgo alto." }],
};

test("una regla por riesgo usa el orden del nivel y ofrece otra ruta compatible", () => {
  expect(decide(task({ risk: "high" }), tiers)).toMatchObject({
    route: { id: "uno", tier: "advanced" }, alternative: { id: "dos" }, confidence: "high",
  });
  expect(decide(task(), tiers)).toMatchObject({
    route: { id: "base" }, alternative: null, confidence: "medium",
  });
});

test("la elección manual prevalece y la alternativa nunca repite la ruta elegida", () => {
  expect(decide(task({ risk: "high", manualRoute: "base" }), tiers)).toMatchObject({
    route: { id: "base" }, alternative: { id: "uno" }, confidence: "high",
  });
  expect(decide(task({ risk: "high", manualRoute: "uno" }), tiers).alternative?.id).toBe("dos");
  expect(decide(task({ risk: "high", manualRoute: "ausente" }), tiers)).toMatchObject({
    status: "needs-review", confidence: "low", route: null, alternative: { id: "uno" },
  });
});

test("un descarte reduce la confianza y el inventario también filtra la alternativa", () => {
  const result = decide(task({ risk: "high" }), tiers, ({ id }) =>
    id === "dos" ? null : { cause: "instance", message: "no disponible" });
  expect(result).toMatchObject({ route: { id: "dos" }, confidence: "medium", alternative: null });
  expect(result.reason).toContain("Se descartó uno");
  expect(decide(task({ uncertain: true }), tiers).confidence).toBe("low");
});

describe("onMissingModel", () => {
  const missing = (...ids: string[]): Unavailability => ({ id }) =>
    ids.includes(id) ? { cause: "missing-model", message: "no tiene su modelo" } : null;
  const strict: PolicyConfig = { ...tiers, onMissingModel: "needs-review" };
  const direct: PolicyConfig = {
    ...strict,
    rules: [
      { id: "directa", when: { kinds: ["bugfix"] }, route: "uno", reason: "Es un bug." },
      { id: "siguiente", when: { kinds: ["bugfix"] }, route: "dos", reason: "Otra regla." },
    ],
  };
  const high = task({ risk: "high" });

  test("omitida o con fallback pasa a la siguiente ruta con el mismo resultado", () => {
    const omitted = decide(high, tiers, missing("uno"));
    expect(omitted).toMatchObject({ status: "proposed", route: { id: "dos" }, confidence: "medium" });
    expect(omitted.reason).toBe("Riesgo alto. Se descartó uno (riesgo): no tiene su modelo.");
    expect(decide(high, { ...tiers, onMissingModel: "fallback" }, missing("uno"))).toEqual(omitted);
  });

  test.each([
    ["por nivel, antes de otra ruta", strict, high, ["uno"], "dos"],
    ["por nivel, antes de la ruta por defecto", strict, high, ["uno", "dos"], "base"],
    ["directa, antes de otra regla", direct, task(), ["uno"], "dos"],
    ["directa, antes de la ruta por defecto", direct, task(), ["uno", "dos"], "base"],
    ["sin ninguna alternativa", direct, task(), ["uno", "dos", "base"], null],
  ])("needs-review detiene una regla %s", (_name, config, input, ids, alternative) => {
    const decision = decide(input, config, missing(...ids));
    expect(decision).toMatchObject({ status: "needs-review", route: null, confidence: "low" });
    expect(decision.alternative?.id ?? null).toBe(alternative);
    expect(decision.reason).toContain("no tiene su modelo");
    expect(decision.reason).toContain("onMissingModel");
    expect(decision.reason).not.toContain("Se descartó dos");
  });

  test("con el modelo presente no cambia nada, aunque falte el de una candidata posterior", () => {
    expect(decide(high, strict)).toEqual(decide(high, tiers));
    expect(decide(high, strict, missing("dos"))).toMatchObject({
      status: "proposed", route: { id: "uno" }, alternative: { id: "base" }, confidence: "high",
    });
    expect(decide(task(), direct, missing("dos", "base"))).toMatchObject({
      status: "proposed", route: { id: "uno" }, alternative: null,
    });
  });

  test("otras incompatibilidades siguen pasando a la siguiente ruta", () => {
    const unavailable: Unavailability = ({ id }) =>
      id === "uno" ? { cause: "instance", message: "usa un modelo que no está en el inventario" } : null;
    expect(decide(high, strict, unavailable).route?.id).toBe("dos");
    // `uno` no es elegible por sus propios límites: que además falte su modelo no detiene la decisión.
    for (const limit of [{ enabled: false }, { capabilities: [] }, { maxRisk: "low" }] satisfies Partial<Route>[]) {
      const routes = [route("base"), route("uno", { tier: "advanced", ...limit }), route("dos", { tier: "advanced" })];
      expect(decide(high, { ...strict, routes }, missing("uno")).route?.id).toBe("dos");
    }
    // Tras ese descarte, `dos` pasa a ser la primera elegible.
    const both: Unavailability = (entry) => unavailable(entry) ?? missing("dos")(entry);
    const blocked = decide(high, strict, both);
    expect(blocked).toMatchObject({ status: "needs-review", route: null, alternative: { id: "base" } });
    expect(blocked.reason).toContain("Se descartó uno");
  });

  test("la ruta por defecto sin regla aplicable conserva su resultado", () => {
    expect(decide(task(), strict, missing("base"))).toEqual(decide(task(), tiers, missing("base")));
  });

  test("la selección manual y la incertidumbre conservan su resultado", () => {
    for (const input of [
      task({ risk: "high", manualRoute: "dos" }),
      task({ risk: "high", manualRoute: "uno" }),
      task({ risk: "high", manualRoute: "ausente" }),
      task({ risk: "high", uncertain: true }),
      task({ risk: "high", uncertain: true, manualRoute: "dos" }),
    ]) {
      expect(decide(input, strict, missing("uno"))).toEqual(decide(input, tiers, missing("uno")));
    }
    expect(decide(task({ risk: "high", manualRoute: "dos" }), strict, missing("uno")).route?.id).toBe("dos");
    expect(decide(task({ risk: "high", manualRoute: "uno" }), strict, missing("uno"))).toMatchObject({
      status: "needs-review", route: null, reason: "La selección manual uno no tiene su modelo.", alternative: { id: "dos" },
    });
    expect(decide(task({ risk: "high", uncertain: true }), strict, missing("uno")).reason).toContain("Clasificación incierta");
  });
});
