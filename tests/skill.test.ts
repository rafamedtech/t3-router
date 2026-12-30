import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { expect, test } from "vitest";

const root = join(import.meta.dirname, "../.claude/skills/t3-router");
const main = join(root, "SKILL.md");
const stages = readdirSync(join(root, "references")).map((name) => join(root, "references", name));

/** Rutas absolutas de los archivos locales que enlaza un documento. */
function links(file: string): string[] {
  return [...readFileSync(file, "utf8").matchAll(/\]\(([^)]+)\)/g)]
    .map((match) => (match[1] ?? "").split("#")[0] ?? "")
    .filter((target) => target !== "" && !/^[a-z]+:/i.test(target))
    .map((target) => resolve(dirname(file), target));
}

/** Texto de una sección de SKILL.md, sin su título. */
function section(title: string): string {
  const body = readFileSync(main, "utf8").split(/^## /m).find((part) => part.startsWith(`${title}\n`));
  if (body === undefined) throw new Error(`Falta la sección «${title}» en SKILL.md`);
  return body.slice(title.length);
}

test("los enlaces de la skill apuntan a archivos que existen dentro de su carpeta", () => {
  for (const file of [main, ...stages]) {
    for (const target of links(file)) {
      expect(existsSync(target), `${relative(root, file)} enlaza ${relative(root, target)}`).toBe(true);
      expect(relative(root, target)).not.toMatch(/^\.\./);
    }
  }
});

test("la tabla de etapas enlaza todos los archivos de references", () => {
  const rows = section("Archivos por etapa").split("\n").filter((line) => line.startsWith("|")).join("\n");
  const linked = [...rows.matchAll(/\]\(([^)]+)\)/g)].map((match) => match[1]);
  expect([...new Set(linked)].sort()).toEqual(stages.map((file) => relative(root, file)).sort());
  expect(stages.map((file) => relative(root, file)).sort()).toEqual([
    "references/hallazgos.md", "references/implementar.md", "references/informes.md",
  ]);
});

test.each([
  ["no sustituir rutas", "No cambies por tu cuenta instancia, modelo, opciones, modo, checkout ni permisos."],
  ["no lanzar sin orden", "Abre un ejecutor solo cuando el usuario ordene implementar el plan mostrado, y un análisis solo cuando apruebe ese hallazgo."],
  ["request una sola vez", "**Ejecuta `request` una sola vez** por solicitud confirmada, justo antes de lanzar."],
  ["otra ejecución exige una orden", "Otra ejecución de un trabajo ya enviado o preparado exige una orden explícita del usuario."],
  ["respuesta perdida", "**No relances ante una respuesta perdida.** Primero busca evidencia del envío"],
  ["hallazgos", "**No apruebes hallazgos por el usuario.** Aprobar un hallazgo solo autoriza analizarlo."],
  ["el orquestador no implementa", "No implementes tú el plan en el hilo orquestador, salvo que el usuario lo pida."],
])("SKILL.md conserva la regla permanente: %s", (_name, rule) => {
  expect(section("Reglas permanentes")).toContain(rule);
});

test("SKILL.md exige leer el archivo de etapa y detenerse si no se puede", () => {
  const text = section("Archivos por etapa");
  expect(text).toContain("Antes de actuar en una etapa, lee completo su archivo");
  expect(text).toContain("Si no puedes leerlo, detente e informa");
});

test("la skill exige dos lecturas de cuota independientes y no consulta proveedores", () => {
  const plan = section("Al preparar o revisar un plan");
  expect(plan).toContain("No consultes proveedores por tu cuenta");
  expect(plan).toContain("`request` necesita otra lectura nueva");
  const stage = readFileSync(join(root, "references/implementar.md"), "utf8");
  expect(stage).toContain("Son siempre dos lecturas independientes");
  expect(stage).toContain("No quites `--quota` ni cambies de ruta para evitar el aviso.");
});

test("SKILL.md no supera 11.000 bytes", () => {
  expect(readFileSync(main).byteLength).toBeLessThanOrEqual(11_000);
});
