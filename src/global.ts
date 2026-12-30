import { lstat, mkdir, readdir, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import * as z from "zod";
import { InputError, readJson, readText, realDirectory } from "./files.ts";
import { configSchema, executionModeSchema, runtimeModeSchema, type Config } from "./schema.ts";

const fields = z.strictObject(configSchema.shape);
const policy = fields.omit({ project: true, runtimeMode: true });
// .partial() conserva el default de Zod y forzaría thread aunque el proyecto herede delegate.
const overrides = policy.extend({ executionMode: executionModeSchema }).partial();
const localFields = fields.extend({ executionMode: executionModeSchema }).partial();
const name = z.string().regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/);
const globalSchema = z.strictObject({
  defaults: policy,
  profiles: z.record(name, overrides).default({}),
});
const registration = z.strictObject({
  root: z.string().startsWith("/").refine((path) => path === resolve(path) && path !== "/"),
  project: z.string().min(1),
  enabled: z.boolean(),
  children: z.boolean().default(false),
  runtimeMode: runtimeModeSchema,
  profile: name.optional(),
  overrides: overrides.optional(),
});
type Project = z.infer<typeof registration>;
const localName = "t3-router.config.json";
const home = () => join(homedir(), ".config/t3-router");
const directory = () => join(home(), "projects");
const defaults = () => readJson(join(home(), "config.json"), globalSchema, "la configuración global");

async function exists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function projects() {
  if (!(await exists(directory()))) return [];
  const files = (await readdir(directory())).filter((file) => file.endsWith(".json")).sort();
  const entries = await Promise.all(files.map((file) => readJson(join(directory(), file), registration, "el proyecto")));
  for (const key of ["root", "project"] as const) {
    if (new Set(entries.map((entry) => entry[key])).size !== entries.length) {
      throw new InputError(`Registro duplicado: ${key}.`);
    }
  }
  return entries;
}

function validate(value: unknown) {
  const result = configSchema.safeParse(value);
  if (!result.success) throw new InputError(`Configuración efectiva inválida: ${z.prettifyError(result.error)}`);
  return result.data;
}

async function effective(entry: Project, local: z.infer<typeof overrides> = {}) {
  const global = await defaults();
  if (entry.profile && !Object.hasOwn(global.profiles, entry.profile)) throw new InputError("Perfil inexistente.");
  return validate({
    ...global.defaults,
    ...(entry.profile ? global.profiles[entry.profile] : {}),
    ...entry.overrides,
    project: entry.project,
    runtimeMode: entry.runtimeMode,
    ...local,
  });
}

const within = (parent: string, path: string) => {
  const rel = relative(parent, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`);
};

async function registrationFor(root: string) {
  return (await projects()).filter((item) => {
    return item.root === root || (item.children && within(item.root, root));
  }).sort((a, b) => b.root.length - a.root.length)[0];
}

/**
 * Raíz del worktree enlazado de Git que contiene `cwd` y la de su checkout principal. Solo lee archivos.
 * El repositorio principal debe apuntar de vuelta al worktree: un `.git` copiado o escrito a mano no
 * hereda el registro ni sus permisos.
 */
async function linkedWorktree(cwd: string) {
  let top = cwd;
  while (!(await exists(join(top, ".git")))) {
    if (dirname(top) === top) return undefined;
    top = dirname(top);
  }
  const dotGit = join(top, ".git");
  if (!(await lstat(dotGit)).isFile()) return undefined;
  const pointer = /^gitdir: (.+)/.exec(await readText(dotGit, "el enlace del worktree"))?.[1];
  if (!pointer) return undefined;
  const link = resolve(top, pointer.trimEnd());
  // Un submódulo también usa un archivo `.git`, pero su carpeta no tiene `gitdir`.
  const reference = join(link, "gitdir");
  // Un enlace simbólico permitiría leer otro archivo como si fuera la referencia de Git.
  if (!(await exists(reference)) || !(await lstat(reference)).isFile()) return undefined;
  const admin = await realpath(link);
  const common = dirname(dirname(admin));
  if (basename(dirname(admin)) !== "worktrees" || basename(common) !== ".git") return undefined;
  // Git guarda rutas reales. Se compara el texto sin usarlo como ruta: un error no puede repetirlo.
  const back = (await readText(join(admin, "gitdir"), "el enlace del worktree")).trimEnd();
  if (resolve(admin, back) !== dotGit) return undefined;
  return { top, main: dirname(common) };
}

/**
 * Carpeta desde la que se resuelve el proyecto. Un worktree sin registro ni configuración propios usa la
 * ruta equivalente de su checkout principal, que puede no existir allí.
 */
async function projectRoot(cwd: string) {
  const root = await realDirectory(cwd, "el proyecto");
  if ((await exists(join(root, localName))) || (await registrationFor(root))) return root;
  const tree = await linkedWorktree(root);
  if (!tree || (await exists(join(tree.top, localName)))) return root;
  // Un registro entre la raíz del worktree y la carpeta actual también es propio, aunque esté desactivado.
  if ((await projects()).some((item) => within(tree.top, item.root) && within(item.root, root))) return root;
  return join(tree.main, relative(tree.top, root));
}

const manifest = z.strictObject({
  extensions: z.array(z.string().regex(/^(?:~\/\.config\/t3-router\/extensions\/)?[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.md$/)).max(16),
});
const markdown = z.string().trim().min(1).max(65536).refine((text) => !text.includes("\0"));

async function document(path: string, scope: "user" | "project") {
  const file = await lstat(path);
  if (!file.isFile() || file.size > 65536) throw new InputError("La extensión debe ser un archivo Markdown de hasta 64 KiB.");
  const result = markdown.safeParse(await readText(path, "la extensión"));
  if (!result.success) throw new InputError("Contenido Markdown vacío o inválido.");
  return { scope, name: basename(path), text: result.data };
}

async function userExtensions() {
  const path = join(home(), "extensions.json");
  if (!(await exists(path))) return [];
  const { extensions } = await readJson(path, manifest, "el manifiesto de extensiones");
  const names = extensions.map((value) => basename(value));
  if (new Set(names).size !== names.length) throw new InputError("Extensión repetida.");
  const documents = [];
  for (const name of names) {
    const file = join(home(), "extensions", name);
    if (!(await exists(file))) throw new InputError("Falta una extensión configurada.");
    documents.push(await document(file, "user"));
  }
  return documents;
}

async function extensions() {
  const cwd = await projectRoot(process.cwd());
  const config = await configAt(cwd);
  const entry = await registrationFor(cwd);
  const root = entry?.enabled && entry.project === config.project ? entry.root : cwd;
  const documents = await userExtensions();
  const annex = join(root, ".claude", "t3-router.md");
  if (await exists(annex)) {
    if (await realDirectoryOrFile(annex) !== annex) throw new InputError("El anexo debe estar en la raíz del proyecto.");
    documents.push(await document(annex, "project"));
  }
  return { extensions: documents };
}

export async function resolveConfig(explicit?: string, cwd = process.cwd()): Promise<Config> {
  if (explicit !== undefined) return readJson(explicit, configSchema, "la configuración");
  return configAt(await projectRoot(cwd));
}

async function configAt(root: string): Promise<Config> {
  const path = join(root, localName);
  const local = await exists(path) ? await readJson(path, localFields, "la configuración local") : undefined;
  // Los archivos completos históricos conservan su comportamiento incluso sin instalación global.
  if (local?.project !== undefined || local?.runtimeMode !== undefined) return validate(local);
  const entry = await registrationFor(root);
  if (!entry?.enabled) throw new InputError("Proyecto sin activar. Consulta t3-router projects o usa init.");
  if (entry.root !== root) {
    const parent = await resolveConfig(undefined, entry.root);
    return validate({ ...parent, ...local });
  }
  return effective(entry, local);
}

async function init(path: string) {
  const root = await realDirectory(path, "el proyecto");
  if (root === "/") throw new InputError("Elige una carpeta de proyecto.");
  const file = join(root, localName);
  const previous = await exists(file) ? await readJson(file, configSchema, "la configuración local") : undefined;
  const global = await defaults();
  const project = previous?.project ?? basename(root);
  const registered = await projects();
  if (registered.some((item) => item.root === root || item.project === project)) {
    throw new InputError("Proyecto ya registrado. Revisa t3-router projects.");
  }
  const differences = Object.fromEntries(Object.entries(previous ?? {}).filter(([key, value]) =>
    key !== "project" && key !== "runtimeMode" && !isDeepStrictEqual(value, Reflect.get(global.defaults, key))));
  const entry = registration.safeParse({
    root, project, enabled: true, runtimeMode: previous?.runtimeMode ?? "approval-required", overrides: differences,
  });
  if (!entry.success) throw new InputError("Datos de registro inválidos.");
  const config = await effective(entry.data);
  if (previous && !isDeepStrictEqual(previous, config)) throw new InputError("El registro cambiaría la configuración.");
  const target = join(directory(), encodeURIComponent(project) + ".json");
  await mkdir(directory(), { recursive: true, mode: 0o700 });
  try {
    await writeFile(target, JSON.stringify(entry.data, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new InputError("Ya existe el archivo de proyecto.");
    throw error;
  }
  return { project, root, target, localTakesPrecedence: Boolean(previous) };
}

export function links(repo: string) {
  const skill = join(repo, ".claude/skills/t3-router");
  return [
    { path: join(homedir(), ".local/bin/t3-router"), target: join(repo, "dist/cli.js") },
    ...[".agents", ".claude"].map((folder) => ({ path: join(homedir(), folder, "skills/t3-router"), target: skill })),
  ];
}

export async function checkProjects() {
  await userExtensions();
  const global = await defaults();
  validate({ ...global.defaults, project: "sample", runtimeMode: "approval-required" });
  for (const profile of Object.values(global.profiles)) {
    validate({ ...global.defaults, ...profile, project: "sample", runtimeMode: "approval-required" });
  }
  const entries = await projects();
  for (const entry of entries.filter((item) => item.enabled)) {
    await effective(entry);
    const config = await resolveConfig(undefined, entry.root);
    if (config.project !== entry.project) throw new InputError("El proyecto local difiere del registro.");
  }
  return { ok: true, projects: entries.length };
}

async function doctor() {
  for (const { path, target } of links(resolve(import.meta.dirname, ".."))) {
    if (!(await exists(path)) || await realDirectoryOrFile(path) !== await realDirectoryOrFile(target)) {
      throw new InputError(`Enlace incorrecto: ${path}`);
    }
  }
  return checkProjects();
}

async function realDirectoryOrFile(path: string) {
  try {
    return await realpath(path);
  } catch (error) {
    throw new InputError(`Destino inaccesible (${path}): ${(error as NodeJS.ErrnoException).code}`);
  }
}

export async function management(args: string[]) {
  const command = z.union([
    z.tuple([z.literal("config"), z.literal("show")]),
    z.tuple([z.literal("init"), z.string().min(1)]),
    z.tuple([z.enum(["doctor", "projects", "extensions"])]),
  ]).safeParse(args);
  if (!command.success) throw new InputError("Comando inválido. Consulta --help.");
  const [action, path] = command.data;
  switch (action) {
    case "config": return resolveConfig();
    case "init": return init(path);
    case "extensions": return extensions();
    case "doctor": return doctor();
    case "projects": return (await projects()).map(({ root, project, enabled, children, profile }) =>
      ({ root, project, enabled, children, profile }));
  }
}
