import { expect, test } from "vitest";
import { decide, type PolicyConfig } from "../src/policy.ts";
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
  const result = decide(task({ risk: "high" }), tiers, ({ id }) => id === "dos" ? null : "no disponible");
  expect(result).toMatchObject({ route: { id: "dos" }, confidence: "medium", alternative: null });
  expect(result.reason).toContain("Se descartó uno");
  expect(decide(task({ uncertain: true }), tiers).confidence).toBe("low");
});
