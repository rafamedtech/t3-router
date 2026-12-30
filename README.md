# T3 Router

Propone un par agente/modelo para cada tarea de T3 Code según reglas locales. Es un paquete independiente: la configuración de cada proyecto vive fuera del código.

El CLI clasifica una ficha mínima, comprueba la disponibilidad de la ruta y reserva el envío tras la confirmación del usuario. El agente de T3 Code lanza el trabajo y aporta la evidencia para verificarlo. Puedes probar el motor sin cuenta, sin Notion y sin abrir hilos.

## Prueba local

Con Node.js 24 y pnpm instalados, ejecuta desde la raíz del repositorio:

```sh
pnpm install --frozen-lockfile
pnpm dry-run
node src/cli.ts decide --config t3-router.config.example.json \
  --task fixtures/demo-bugfix.json --plan fixtures/plan.md --inventory fixtures/inventory.json
```

El ejemplo devuelve una propuesta para `DEMO-01`. El inventario es ficticio. No uses la propuesta de muestra para enviar trabajo real. Para probar el caso que requiere revisión, sustituye la ficha por `fixtures/demo-ambigua.json`. El código de salida esperado es 3.

## Requisitos

| Herramienta | Versión | Dónde se fija |
| --- | --- | --- |
| Node.js | 24 LTS (24.11.1 o posterior) | `.node-version`, `engines` |
| pnpm | 10.34.9 | `packageManager` |
| TypeScript, Vitest, Zod | exactas | `package.json`, `pnpm-lock.yaml` |

## Verificar desde un checkout limpio

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
pnpm dry-run
node dist/cli.js --help
```

La instalación necesita red o la caché de pnpm. Lo demás funciona sin red.

`t3.json` agrega la acción manual **Dry run** en T3 Code. No se ejecuta al crear worktrees.

## Uso desde un hilo de T3 Code

Con la skill instalada y el proyecto registrado, puedes trabajar desde un hilo de T3 Code:

1. Pide un plan: «Usa t3-router y prepara el plan para conservar el filtro al cambiar de página». Al final aparece «Agente / modelo propuesto». Nada se ejecuta.
2. Ordena «implementa este plan», o «implementa con <modelo>» para cambiar la ruta. Se lanza un ejecutor (un hilo nuevo, por defecto) y el agente informa si corrió el modelo confirmado.

Para elegir a mano, usa «implementa con <modelo>». El router solo interviene con un proyecto activo o un archivo local completo.

## Instalación global de usuario

Desde este repositorio, después de instalar las dependencias, elige una configuración completa de confianza como base. La primera instalación copia sus reglas, rutas y modo de ejecución a `~/.config/t3-router/config.json`, excluyendo la identidad y los permisos. El ejemplo del repo solo sirve para pruebas.

```sh
pnpm setup:global /ruta/al/t3-router.config.json
t3-router init /ruta/al/proyecto
t3-router projects
t3-router doctor
```

Incluye `~/.local/bin` en PATH. Los enlaces de usuario en `~/.agents/skills` y `~/.claude/skills` apuntan a la misma skill de este checkout. El CLI apunta a `dist/cli.js`. Mantén el checkout en su ubicación. Los cambios en la skill se ven directamente al recargar el proveedor o abrir sesión. Para actualizar tras cambiar el código, ejecuta **`pnpm update:global`** en este repo. Comprueba tipos, pruebas, muestra y proyectos antes de compilar. Para reparar enlaces ausentes usa `pnpm setup:global` sin argumento. Se conservan los archivos ajenos y la configuración existente.

### Registrar y migrar

- `init` registra la ruta real en `~/.config/t3-router/projects/`. Sin archivo previo toma el nombre de la carpeta y permisos `approval-required`. Con archivo completo conserva identidad, permisos y diferencias respecto de la base. Rechaza duplicados. No modifica el repo consumidor.
- Al migrar, guarda una copia privada del archivo completo fuera del proyecto y retíralo de la raíz después de registrar. Comprueba `t3-router config show` desde el proyecto y compara con la configuración anterior. Separa las instrucciones particulares en `.claude/t3-router.md` y elimina las copias locales de la skill una vez verificada la global. Conserva el registro de envíos.
- `enabled: false` desactiva la entrada. `children: true` extiende la activación a subdirectorios, incluso repos hijos. Gana la raíz registrada más cercana. Un worktree enlazado de Git sin registro ni `t3-router.config.json` propios usa el registro, la configuración local y el anexo de la ruta equivalente en su checkout principal, con sus permisos. No aplica a repositorios bare ni a worktrees de un submódulo. Si mueves o borras un worktree a mano, ejecuta `git worktree prune`: la referencia antigua conserva el acceso. Para volver al flujo anterior restaura el archivo completo y la skill respaldada y desactiva la entrada.
- No compartas la salida de `config show` ni subas configuraciones privadas al repositorio.

### Prioridad y perfiles

`--config` elige un archivo completo de forma explícita. Un archivo completo en la raíz funciona por sí solo, incluso sin registro. Para heredar usa un archivo parcial sin `project` ni `runtimeMode`. La prioridad de menor a mayor es `defaults`, perfil opcional de `profiles`, `overrides` del registro y archivo local parcial. Las listas se reemplazan completas. Se valida el resultado antes de decidir. Una referencia inválida detiene la operación.

Ejemplo de entrada privada para un workspace ficticio, con un perfil definido en `config.json` como `"profiles": {"desarrollo": {"executionMode": "delegate"}}` junto a `defaults`.

```json
{
  "root": "/ruta/demo",
  "project": "demo",
  "enabled": true,
  "children": true,
  "runtimeMode": "approval-required",
  "profile": "desarrollo",
  "overrides": {}
}
```

## Uso manual del CLI

```sh
cp t3-router.config.example.json t3-router.config.json
pnpm build
```

Git ignora `t3-router.config.json`. Usa `--config <ruta>` para otra ubicación.

1. **Proponer.** Guarda la respuesta de `orchestrator_capabilities` en un archivo y ejecuta:

   ```sh
   node dist/cli.js decide --task ficha.json --plan plan.md --inventory inventario.json
   ```

   Muestra la ruta, el modo, el checkout, los permisos, el motivo y un `requestId`. No ejecuta nada.

2. **Confirmar.** Con la orden «implementa este plan», guarda ese `requestId` en la variable `REQUEST_ID` y úsalo para reservar el envío:

   ```sh
   node dist/cli.js request --task ficha.json --plan plan.md --inventory inventario.json --confirm "$REQUEST_ID" \
     --log ~/.local/state/t3-router/registro.jsonl > request.json
   ```

   Para «implementa con X», repite los dos pasos con `--route X`. Si el plan, la ruta, el modelo, los permisos, el modo, el checkout o el intento cambiaron, el comando se detiene y muestra la propuesta actual.

   `--log` es obligatorio en `request` y no tiene valor por defecto: es el mismo registro que escribe `verify`. Antes de entregar la solicitud, `request` agrega una reserva (`prepared`): ejecútalo una vez y justo antes de enviar. Si ya hay una línea del mismo trabajo, en cualquier modo, se detiene con código 3 y muestra los envíos anteriores en `previousDispatches`, sin preparar nada. Si no puede escribir la reserva, tampoco entrega la solicitud. Si el archivo no existe, no hay envíos. Una línea corrupta se salta con un aviso en stderr.

3. **Enviar.** Llama una sola vez a la herramienta que indica `tool`. Para un subagente, sigue «Lanzar un subagente» de la skill. Para un hilo, la [skill](.claude/skills/t3-router/SKILL.md) identifica al orquestador y a sus ejecutores con una clave común, por ejemplo `[Orquestador · 1234abcd] Catálogo` y `[Ejecutor · 1234abcd] DEMO-17`. Para `t3_thread_launch` adapta el título en una copia de `arguments` y antepone al plan una cabecera de coordinación con la tarea, el `requestId`, el enlace real de T3 al orquestador y sus IDs completos de hilo y entorno disponibles. Conserva la solicitud original para verificar. Guarda `launch.json` y la asociación de solicitud, hilo ejecutor y turno.

4. **Comprobar.** Guarda las respuestas de `t3_thread_launch` y `t3_thread_read`:

   ```sh
   node dist/cli.js verify --request request.json --launch launch.json --thread thread.json --log ~/.local/state/t3-router/registro.jsonl
   ```

   Solo `verified` significa que corrió el modelo confirmado. No dice si el trabajo está bien hecho.

   `--log` agrega una línea JSON con proyecto, tarea, ruta, versión de la política, tiempos y resultado. Si el trabajo terminó y falta su cierre, la salida incluye `outcomePending: true`, que no se guarda. Conserva el registro mientras necesites detectar envíos repetidos.

5. **Cerrar.** Al aceptar, rechazar o abandonar la entrega, guarda su resultado en `resultado.json` y agrégalo al registro:

   ```json
   {
     "result": "accepted",
     "criteriaTotal": 5,
     "criteriaFirstPass": 4,
     "corrections": 1,
     "userInterventions": 0,
     "cause": "executor"
   }
   ```

   ```sh
   node dist/cli.js outcome --work "$WORK_ID" --result resultado.json --log ~/.local/state/t3-router/registro.jsonl
   ```

   `WORK_ID` es el `workId` de `request.json` o de `verify`. Si `request.json` no lo trae, es su `clientRequestId`.

   | Campo | Valor |
   | --- | --- |
   | `result` | `accepted`, `accepted-after-takeover` (lo terminó el orquestador u otro), `rejected` o `abandoned` |
   | `criteriaTotal`, `criteriaFirstPass` | Criterios del plan, y cuántos comprobó el orquestador como cumplidos en la primera entrega declarada terminada |
   | `corrections` | Turnos pedidos al ejecutor para corregir. Responder a una pregunta suya no cuenta |
   | `userInterventions` | Mensajes del usuario necesarios para corregir o desbloquear después del lanzamiento. La orden inicial y la aceptación no cuentan |
   | `cause` | `none`, `executor`, `plan`, `environment` o `scope-change`: la causa principal si hubo correcciones o no se aceptó |

   Sin una reserva de ese trabajo, no escribe nada y sale con 3. Repetir el mismo cierre no agrega otra línea. Un cierre distinto sale con 3 y exige `--replace`, que agrega una línea: vale la última. El cierre no libera la reserva, así que el trabajo sigue bloqueado.

   Al preparar otro envío, `request` avisa por stderr cuántos trabajos terminados del mismo proyecto siguen sin cierre. El aviso no bloquea ni cambia el código de salida. Solo cuenta envíos preparados con esta versión o una posterior y con un estado final registrado por `verify`: un subagente `native` sin turno legible no aparece.

### Qué guarda el registro

- **Al preparar:** proyecto, ID de tarea, versión de la política, modo, identificadores, `kind`, `complexity`, `risk`, instancia, modelo, opciones, ID y nivel de la ruta, si se eligió a mano y el intento. `kind` se guarda solo si figura en `rules[].when.kinds` de la configuración o es `bugfix`, `feature`, `refactor`, `docs`, `test`, `migration` o `config`. Si no, se guarda `other`.
- **Al verificar:** la ruta pedida, el modelo efectivo, los estados, los tiempos, los IDs de hilo, tarea hija y turno, y la explicación que genera el CLI.
- **Al cerrar:** los seis campos del resultado.

No guarda el plan, títulos, conversaciones ni texto libre sobre el resultado. Tampoco `requiredCapabilities`, `uncertain` ni `manualRoute` de la ficha. El registro solo crece: ningún comando reescribe líneas. Un CLI anterior lee un registro con cierres y mantiene los bloqueos.

### Entre el orquestador y el ejecutor

El ejecutor informa cambios, pruebas, decisiones pendientes y tareas detectadas al cerrar cada turno. El orquestador transmite las respuestas del usuario al mismo ejecutor y revisa el nuevo resultado. Este intercambio depende de las herramientas de T3 y de la skill. El CLI por sí solo no envía mensajes.

T3 puede omitir `delegatedFrom`. El primer mensaje del ejecutor o del hilo de análisis conserva el ID completo de retorno y el enlace del orquestador cuando T3 lo proporciona. Para comprobar el origen, lee esa cabecera con `t3_thread_read` desde `afterPosition: -1`. En el orquestador, contrasta el `senderThreadId` de cada informe con el ID devuelto por `t3_thread_launch`. Si hay discrepancias, suspende el reenvío de decisiones hasta aclararlas.

Si aparece un problema independiente, el orquestador propone una tarea con evidencia. Al aprobar la propuesta, abre un hilo `[Impacto · 1234abcd] DEMO-17/H1 · Validar precios` con su propia instancia y modelo. Ese hilo ejecuta la skill `impacto` del proyecto en modo de solo lectura y devuelve el plan. Aprobar el análisis no autoriza modificar tareas ni implementar. Si el proyecto carece de `impacto`, el orquestador informa el bloqueo.

Si el envío falla sin respuesta clara, no lo repitas: T3 puede crear otro ejecutor con el mismo identificador. Busca el hilo, léelo desde `afterPosition: -1` y ejecuta `verify` con `--request`, `--thread` y `--log`, sin `--launch`. Solo registra el hilo si recibió el `requestId`. Sin esa evidencia, el envío queda bloqueado. Usa `--attempt 2` solo para repetir a propósito: da otro `requestId`, que no está en el registro.

### Modo de ejecución

El modo decide quién ejecuta el plan, no el modelo. Se fija con `executionMode` en la configuración o con `--mode` en `decide` y `request`.

| Modo | Ejecutor | Evidencia |
| --- | --- | --- |
| `thread` (por defecto) | Hilo independiente, `t3_thread_launch` | Modelo, opciones y permisos |
| `delegate` | Subagente gestionado por T3, `delegate_task`; admite otro proveedor | Lo anterior, más orquestador y checkout |
| `native` | Subagente del propio proveedor, con la ruta del orquestador | Incompleta: siempre `unverified` |

`--checkout` acepta `current` (por defecto), la ruta absoluta del worktree donde ya trabaja el orquestador o `new-worktree`, solo con `delegate`. Un worktree nuevo sale del commit actual, sin cambios locales. Los otros dos comparten archivos con el orquestador y no aíslan los cambios.

`delegate` y `native` necesitan en el inventario `parentThreadId`, `inheritedProviderInstanceId`, `inheritedModel`, `inheritedOptions` y `runtimeMode` de `orchestrator_capabilities`. Si el modo no puede cumplir la ruta o los permisos, el resultado es `needs-review`.

Para comprobar un subagente agrega `--status task.json`, con la respuesta de `task_status`. `childState` indica si trabaja, espera una respuesta o terminó, y `alreadyLogged` señala un turno ya registrado.

**Volver al modo histórico:** quita `executionMode` o usa `--mode thread`. El registro sigue evitando reenvíos entre modos. Si además vuelves a un CLI anterior, quita antes `executionMode`, porque rechaza ese campo, y revisa a mano los envíos `delegate` y `native`: ese CLI no los reconoce. No borres el registro mientras haya envíos sin cerrar.

`--dry-run --fixture <ficha>` da una decisión de muestra sin plan ni inventario.

| Código | Significado |
| --- | --- |
| 0 | Ruta propuesta, solicitud preparada, modelo verificado o cierre registrado |
| 2 | Argumentos o archivos inválidos |
| 3 | Hay que detenerse: requiere revisión, confirmación o verificación |

### Configuración

- `runtimeMode`: permisos del hilo nuevo. T3 no permite superar los del hilo que lo crea: para `full-access`, el orquestador también debe correr en `full-access`.
- `executionMode`: `thread`, `delegate` o `native`. Si falta, `thread`.
- `routes`: catálogo de instancia + modelo, con capacidades, riesgo máximo (`maxRisk`) y opciones del modelo (`options`).
- `executedModels`: nombres que T3 informa como modelo efectivo, si no coinciden con `model`. Usa solo alias que hayas verificado.
- `routes[].tier` es opcional. Cada proyecto agrupa sus modelos en `economy`, `standard` o `advanced`. El nivel no cambia los límites de riesgo.
- Cada regla de `rules` indica exactamente un destino, `route` o `tier`. En `when` se combinan `kinds`, `complexity` y `risk`. Deben cumplirse todos los filtros presentes. Dentro de cada lista basta una coincidencia. Un nivel de destino debe tener rutas en el catálogo.
- Gana la primera regla compatible. Dentro de un nivel se respeta el orden de `routes`.
- `defaultRoute`: ruta cuando ninguna regla aplica.
- `onMissingModel`: `fallback` o `needs-review`. Si falta, `fallback`. Consulta [Modelo ausente](#modelo-ausente).
- `rules[].quotaTieBreak`: `true` compara la cuota de las rutas de una regla con `tier`. Si falta, no se compara. Consulta [Desempate por cuota](#desempate-por-cuota).

Los nombres de modelo son ilustrativos. Confirma los identificadores y opciones en el inventario de tu proveedor antes de configurar las rutas.

### Modelo ausente

Por defecto, si el modelo de una regla no aparece en el inventario, se descarta esa ruta y se propone la siguiente compatible. Para detenerte y decidir tú, agrega esta opción a la configuración del proyecto:

```json
{ "onMissingModel": "needs-review" }
```

- Se aplica a la primera ruta elegible de las reglas que coinciden, con destino `route` o `tier`, antes de pasar a otra ruta, a otra regla o a `defaultRoute`. Una ruta es elegible si está habilitada, admite el riesgo y las capacidades de la tarea, y su instancia está disponible.
- El resultado es `needs-review` con código 3, `route` y `requestId` en `null`, y el modelo ausente en `reason`. `request` se detiene igual, sin preparar la solicitud ni reservar el envío, aunque recibas una confirmación anterior.
- `alternative` muestra una ruta compatible con la tarea, el inventario y el modo de ejecución, o `null`. Nunca se aplica sola: para usarla, repite `decide` con `--route <id>` y confirma.
- La comprobación usa todos los `--inventory` combinados. La lista normal de T3 puede ser corta: antes de cambiar de ruta, agrega la respuesta de una búsqueda del modelo con otro `--inventory`.
- No cambia la selección manual, las fichas inciertas, los demás descartes ni la falta de modelo en una candidata posterior a la elegida. Tampoco cambia el `requestId`. `--dry-run` no lee inventario, así que nunca detecta un modelo ausente.

Antes de volver a una versión anterior del CLI, retira `onMissingModel` de todas las configuraciones, también de perfiles y registros: esas versiones rechazan el campo.

### Desempate por cuota

Opcional y desactivado por defecto. Una regla con `tier` puede proponer, entre sus rutas compatibles, la que tiene más cuota disponible:

```json
{
  "id": "cambio-simple",
  "when": { "complexity": ["low"], "risk": ["low"] },
  "tier": "economy",
  "quotaTieBreak": true,
  "reason": "Cambio acotado de baja complejidad."
}
```

El CLI no consulta proveedores. Tú le das una lectura con `--quota <cuotas.json>`, solo en `decide` y `request`. Los demás comandos y `--dry-run` rechazan esa opción sin leer el archivo.

```json
{
  "schemaVersion": 1,
  "groups": [
    {
      "id": "suscripcion-a",
      "measuredAt": "2026-01-10T12:00:00Z",
      "complete": true,
      "exhausted": false,
      "windows": [
        { "id": "cinco-horas", "remainingPercent": 72, "resetsAt": "2026-01-10T15:00:00Z" },
        { "id": "semanal", "remainingPercent": 40, "resetsAt": "2026-01-14T00:00:00Z" }
      ]
    }
  ],
  "routes": [{ "route": "codex-rapido", "groups": ["suscripcion-a"] }]
}
```

- `groups`: un grupo por saldo. `measuredAt` es la hora de la medición, no la de la exportación. `complete` es `false` si falta una ventana o si puede aplicarse otro límite sin identificar. `exhausted` es `true` si el proveedor declara alcanzado el límite. Los IDs de grupo, y los de ventana dentro de cada grupo, no se repiten: un duplicado invalida el archivo.
- `routes`: qué grupos consume cada ruta. La asociación es explícita: nunca se deduce de la instancia ni del modelo. Las rutas que comparten un saldo citan el mismo grupo y obtienen el mismo margen.

**Cómo se decide:**

- El margen de una ruta es el menor `remainingPercent` de todas las ventanas de todos sus grupos. No se estima a partir de tokens.
- Se comparan todas las rutas compatibles de la regla que ya ganó por prioridad. Un empate conserva el orden de `routes`. `reason` muestra los márgenes comparados.
- Si falta una lectura fiable de alguna de ellas, no hay desempate, se conserva el orden y `reason` lo indica. No es fiable una medición futura o de más de 15 minutos, un grupo con `complete: false`, sin ventanas o con una ventana ya reiniciada, ni una ruta sin asociación.
- No cambia la prioridad entre reglas, las reglas con `route`, la ruta por defecto, la selección manual, las fichas inciertas ni `onMissingModel`. Si la ganadora no cabe en el modo de ejecución, el resultado es `needs-review`: no se pasa a otra.

**Cuota agotada:** con `--quota`, si la ruta elegida está agotada, el resultado es `needs-review` con código 3, también en una selección manual, una ruta fija o la ruta por defecto, y aunque la regla no tenga `quotaTieBreak`. Hay agotamiento con una medición reciente y una ventana vigente en 0, o con `exhausted: true` sin ventanas reiniciadas. `alternative` nunca muestra una ruta agotada y no se aplica sola.

**Confirmación:** usa `--quota` en `decide` y en `request`, cada vez con una lectura nueva. Si entre ambas cambia la ruta o se agota, `request` termina con código 3 sin reservar. Si solo cambia el porcentaje, el `requestId` es el mismo y la confirmación sirve. Sin `--quota`, `request` no puede detectar el agotamiento. La lectura no se guarda en la solicitud ni en el registro.

Un archivo mal formado termina con código 2, sin mostrar sus valores. Para desactivar el desempate, quita `quotaTieBreak` o ponlo en `false`. Antes de volver a una versión anterior del CLI, retíralo de todas las configuraciones: esas versiones rechazan el campo.

### Ficha de tarea

Solo admite `id`, `kind`, `complexity`, `risk`, `requiredCapabilities`, `uncertain` y `manualRoute`. Cualquier otro campo se rechaza, para que no entren contenido, datos de clientes ni historial. Las fichas de `fixtures/` son ficticias.

### Precedencia

Riesgo máximo, capacidades y disponibilidad filtran todas las rutas. Una selección manual compatible prevalece incluso si la ficha es incierta. Una selección incompatible o una ficha incierta sin selección manual produce `needs-review`.

`decide` y `--dry-run` explican la confianza en la selección con `confidence` y `confidenceReason`. Es alta (`high`) para una selección manual válida o la primera coincidencia sin descartes, media (`medium`) al descartar candidatas previas o usar la ruta por defecto y baja (`low`) cuando se requiere revisión. No estima la probabilidad de éxito de la implementación.

`alternative` muestra la siguiente ruta distinta y compatible de las reglas aplicables o de la ruta por defecto. Si no existe, vale `null`. Para elegirla, repite `decide` con `--route <id>` y usa ese mismo argumento y la nueva confirmación en `request`. Nunca se reintenta automáticamente. El modo de muestra omite la comprobación de inventario para ambas rutas.

## Estructura

| Ruta | Contenido |
| --- | --- |
| `src/cli.ts`, `src/run.ts` | CLI |
| `src/policy.ts` | Política, sin entrada ni salida |
| `src/adapters/` | Ficha de la tarea, inventario de T3, lectura de cuotas (`quota.ts`), registro de envíos, y preparación (`t3-dispatch.ts`) y verificación (`t3-verify.ts`) del envío |
| `src/schema.ts` | Contratos de configuración, ficha, cuotas, solicitud y resultado |
| `.claude/skills/t3-router/` | Skill que une el plan, el CLI y T3 Code. `SKILL.md` cubre la preparación del plan y las reglas permanentes; `references/` contiene las instrucciones de cada etapa posterior (`implementar.md`, `informes.md` y `hallazgos.md`), que se leen al llegar a ella; `.agents/skills` la enlaza para Codex |
| `src/global.ts` | Registro de proyectos y resolución de configuración |
| `scripts/install-global.ts` | Instalación de los enlaces de usuario |

## Integraciones y privacidad

Puedes aportar una tarea en texto o leerla mediante una integración externa. Para usar Notion, conecta tu propia herramienta con los permisos mínimos. Mantén los enlaces, identificadores de bases de datos y credenciales fuera de Git. El motor solo necesita la ficha. La skill opcional `impacto` pertenece al proyecto que la proporciona.

Consulta [Seguridad](SECURITY.md) para manejar los archivos de trabajo y [Contribuciones](CONTRIBUTING.md) para validar cambios.

## Licencia

[MIT](LICENSE). El campo `private` de `package.json` evita publicaciones accidentales en npm.

## Extensiones Markdown opcionales

La skill invoca `t3-router extensions` desde un proyecto activo. El comando devuelve JSON con los textos de usuario en el orden declarado y al final el anexo del proyecto `.claude/t3-router.md`, si existe. Sin extensiones devuelve una lista vacía. En un workspace registrado con `children: true` usa el anexo de la raíz registrada.

Para personalizar el flujo, crea `~/.config/t3-router/extensions.json` fuera del repositorio y guarda los documentos en `~/.config/t3-router/extensions/`.

```json
{
  "extensions": ["workflow.md", "~/.config/t3-router/extensions/review.md"]
}
```

Por ejemplo, en `review.md` puedes pedir que el informe incluya las pruebas y sus resultados. Usa hasta 16 archivos Markdown regulares, sin enlaces individuales ni subdirectorios, de hasta 64 KiB cada uno. Revisa los textos antes de habilitarlos. El CLI no ejecuta Markdown ni modifica la política al leerlo. Un archivo vacío, ausente o inválido detiene la carga. El manifiesto es exclusivo del usuario. Los repositorios no pueden agregar rutas al manifiesto.

La salida puede ser privada. No la publiques ni la adjuntes a incidencias. El agente interpreta estas preferencias dentro del alcance autorizado. La selección, los permisos, la confirmación y el control de duplicados siguen a cargo del flujo habitual.
