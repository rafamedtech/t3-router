# Implementar un plan

Las reglas permanentes y la preparación de [SKILL.md](../SKILL.md) siguen vigentes. En un hilo independiente, después de lanzar lee [informes.md](informes.md) y comprueba el origen. Léelo también antes de tramitar cualquier informe.

## Al recibir la orden de implementar

La orden del usuario sobre el plan mostrado confirma la ruta, el modo, el checkout y los permisos mostrados, y el lanzamiento del ejecutor. No pidas otra confirmación. Cambiar cualquiera de ellos exige otro `decide` y mostrar la propuesta nueva.

1. **«Implementa este plan»:** usa el `requestId` de la propuesta mostrada. **«Implementa con X»:** busca la ruta con ese modelo en la configuración, ejecuta `decide` con `--route <id>` y usa el `requestId` nuevo. Si X no corresponde a una sola ruta, pregunta y no edites la configuración sin permiso. Si el usuario pide agregar la ruta y conoces el nombre con que T3 informa ese modelo, ponlo en `executedModels`.
2. Actualiza `inventario.json` y ejecuta `request` con los mismos argumentos, `--confirm <requestId>` y `--log ~/.local/state/t3-router/registro.jsonl`. Guarda la salida en `request.json`. Con código 3, no abras nada: muestra el motivo y la alternativa, y espera.
   - Si la propuesta usó `--quota`, sigue antes «Lectura de cuotas».
   - `request` reserva el envío en el registro. Ejecútalo una sola vez y justo antes de lanzar.
   - Si la salida trae `previousDispatches`, ese trabajo ya se envió o se preparó, quizá en otro modo: muestra cada envío anterior (`threadId`, `mode`, `status`, `loggedAt`) y espera. Si solo hay `prepared`, con o sin `closed`, sigue «Respuesta perdida». Solo si el usuario pide otra ejecución a propósito, repite `decide` y `request` con `--attempt 2` y usa el `requestId` nuevo.
   - Si avisa por stderr de trabajos terminados sin cierre, no detengas el lanzamiento: tramítalos después con «Cerrar el trabajo» de [informes.md](informes.md).
3. **Lanza con la herramienta que indica `tool`**, una sola vez. Con `delegate_task` o `native-subagent`, sigue «Lanzar un subagente» en lugar de los pasos 3 a 6. Con `t3_thread_launch`, **identifica los hilos antes de lanzar.** Usa el `parentThreadId` de `orchestrator_capabilities` para leer tu propio hilo con `t3_thread_read`. Si no puedes identificarlo, detente y explica el problema. Usa los primeros ocho caracteres distintivos del ID como clave estable (omite prefijos comunes y amplía si hay colisión). Con `t3_thread_update(action: "rename")` en tu hilo conserva el asunto y antepone `[Orquestador · <clave>]` una sola vez. Reutiliza la misma clave para todos sus ejecutores.
   - Llama a `t3_thread_launch` con una copia de `arguments`. Cambia solo el título visible a `[Ejecutor · <clave>] <id de tarea>` y agrega `generateTitle: false` y `notifyOnCompletion: true`. Por ejemplo, `[Orquestador · a81c09ef] Catálogo` y `[Ejecutor · a81c09ef] DEMO-17`. Si conoces el entorno, incluye `delegatedFrom` con `environmentId`, `threadId` completo y `title` del orquestador. No inventes valores.
   - En `message` antepone al texto exacto de `plan.md` una cabecera de coordinación con el ID de tarea, el `link` real del orquestador si está disponible (busca su ID exacto en `t3_thread_list` del proyecto de origen), el `threadId` completo de retorno y su `environmentId` si está disponible. Incluye también `Modo: thread` y el `requestId` confirmado. Nunca fabriques el enlace ni uses la clave corta como sustituto de los IDs. Mantén intactos el plan, el identificador de solicitud y `request.json`: `verify` toma el ID de tarea del título original. Guarda la respuesta completa en `launch.json` y conserva la asociación recuperable entre tarea, `requestId`, enlace/ID del hilo ejecutor y `runId`/turno.
   - **Carpeta de trabajo:** `arguments` ya trae `workspaceStrategy` si pasaste `--checkout` con la ruta de tu worktree. Sin eso, el hilo nuevo trabaja en el checkout principal. Usa otro valor solo si el usuario lo pide.
   - Enseguida, ejecuta `verify --request request.json --launch launch.json --log ~/.local/state/t3-router/registro.jsonl`. Da `unverified` y código 3 porque falta leer el turno; es lo esperado. Así el envío queda en el registro antes de que termine el turno y una orden repetida se detiene en `request`.
   - Si la respuesta se pierde, sigue «Respuesta perdida». Si T3 la rechaza, sigue «Rechazo de T3».
4. Espera el turno inicial con `t3_thread_wait` usando `threadId` y `runId` de la respuesta, lee el hilo con `t3_thread_read` y guarda la respuesta en `thread.json`; bastan `thread.threadId`, `thread.runtimeMode` y `recentRuns` completo, con `startedAt` y `completedAt`. Ejecuta `verify --request request.json --launch launch.json --thread thread.json --log ~/.local/state/t3-router/registro.jsonl`.
5. Incluye el enlace del hilo y el resultado en el informe que corresponda según el proyecto:
   - `verified`: corrió el modelo confirmado. No afirmes por eso que la tarea está terminada.
   - `unverified`: di que no se pudo comprobar. Si el turno sigue en curso, repite al terminar.
   - `mismatch`: di qué difiere y espera. No abras otro hilo.
6. Al aceptar, rechazar o abandonar la entrega, sigue «Cerrar el trabajo» de [informes.md](informes.md) antes de informar el cierre al usuario.

## Lectura de cuotas

Solo se aplica si `decide` usó `--quota`. Son siempre dos lecturas independientes: una para `decide` y otra, tomada después de la orden y justo antes, para `request`. También necesita una lectura nueva cada `decide` que repitas.

1. Obtén la lectura como indicó el usuario o el anexo del proyecto y guárdala en otro archivo de la carpeta temporal. No reutilices la anterior, no cambies `measuredAt` ni otros valores, y no la copies al plan, a la ficha, a informes ni a logs.
2. Ejecuta `request` con los mismos argumentos y `--quota <lectura nueva>`.
3. Con código 3, no hay reserva. Si otra ruta tiene más margen, muestra la propuesta nueva y espera la orden: ejecuta entonces `decide` con otra lectura para obtener el `requestId` que se confirma. Si la ruta elegida está agotada, muestra el motivo y la alternativa, y espera. No quites `--quota` ni cambies de ruta para evitar el aviso.
4. Si no puedes obtener la segunda lectura, no ejecutes `request`: informa y espera.

Un porcentaje distinto con la misma ruta conserva el `requestId` y no exige otra confirmación.

## Lanzar un subagente

1. Escribe la tarea: una cabecera con `Modo: delegate` o `Modo: native`, el ID de tarea y el `requestId` confirmado, seguida del texto exacto de `plan.md`. El subagente no ve esta conversación.
2. **`delegate`:** llama a `delegate_task` con `arguments` sin cambios y ese texto en `task`. Guarda la respuesta completa en `launch.json`.
   **`native`:** usa el subagente de tu proveedor sin cambiar modelo, opciones ni permisos, y sin copiarle el historial. Guarda en `launch.json` los identificadores que devuelva: `{"agentId": …, "childThreadId": …}`. Omite el que no tengas. Si tu herramienta no permite heredar la ruta, no lances y dilo.
3. Enseguida, ejecuta `verify --request request.json --launch launch.json --log ~/.local/state/t3-router/registro.jsonl`. Da `unverified` y código 3, como se espera. Así la asociación entre solicitud, orquestador, tarea hija y turno queda registrada.
4. Sigue el campo `next` de la respuesta: termina tu turno o avanza en otra cosa, y espera el aviso de finalización. No consultes `task_status` ni el hilo en bucle. Mientras trabaja, no edites los archivos que comparte ni lances otro ejecutor sobre ellos. T3 no te avisa si el ejecutor pide una aprobación: con permisos `approval-required` o `auto-accept-edits`, pasa el `link` al usuario al lanzar y dile que puede tener que responder ahí.
5. Al llegar el aviso, guarda `task_status` en `task.json` y `t3_thread_read` del `childThreadId` en `thread.json` (los campos `thread` y `recentRuns` completos: los permisos y el checkout solo están ahí). Ejecuta `verify` con `--launch`, `--status task.json`, `--thread thread.json` y `--log`. En `native` no hay `task_status`.
6. Actúa según `childState`, que no depende de `status`:

   | `childState` | Qué hacer |
   | --- | --- |
   | `starting`, `working` | Sigue activo. Espera el aviso |
   | `waiting` | Espera a sus hijos o tiene una solicitud sin identificar. Pasa el `link` al usuario por si debe responder y espera |
   | `question` | Lleva la pregunta al usuario y responde con `t3_pending_request` en `childThreadId` |
   | `approval` | Solo el usuario puede aprobarla en T3. Pásale el `link` y espera |
   | `failed`, `cancelled`, `interrupted` | Informa qué quedó hecho y espera. No lo relances |
   | `result-available` | Revisa cambios, pruebas, pendientes y hallazgos antes de informar |

7. Si `alreadyLogged` es `true`, ese turno ya se registró: es un aviso repetido o un reinicio. Comprueba en tu hilo si ya lo comunicaste y no lo entregues dos veces.
8. **Continuar.** Para una pregunta en la respuesta final o una corrección, usa `t3_thread_send` en modo `auto` al mismo `childThreadId`. Devuelve otro `taskId`: espera su aviso, guarda su `task_status` como `launch.json` y repite `verify`. Debe conservar el hilo; si no, da `mismatch`. T3 no acepta mensajes en un subagente `native`: usa la herramienta de seguimiento de tu proveedor con el mismo agente.
9. **Cancelar.** Solo si el usuario lo pide, con `task_cancel`. `cancel_requested` solo confirma la petición: lee `task_status` y repite `verify`. Si responde `completed`, el turno ya había terminado y no se canceló nada. No lances un sustituto.
10. **Cerrar.** Al aceptar, rechazar o abandonar la entrega, sigue «Cerrar el trabajo» de [informes.md](informes.md) antes de informar el cierre al usuario.

## Respuesta perdida

La reserva de `request` impide preparar otro envío. No repitas la llamada: primero busca evidencia.

1. Busca el ejecutor con `t3_thread_list`: por `clientRequestId` en modo `thread`, o por título (`titleContains`) con `includeSubagents: true` en los demás, entre los hijos de este hilo: `clientRequestId` no encuentra subagentes. Una búsqueda vacía no prueba que no exista: puede estar en curso.
2. Si hay un candidato, léelo con `t3_thread_read`, `afterPosition: -1` y `runLimit: 50`, guarda la respuesta con sus `items` en `thread.json` y ejecuta `verify --request request.json --thread thread.json --log <registro>`, sin `--launch`. Solo lo acepta si el hilo recibió el `requestId`. Después sigue con ese ejecutor.
3. Sin evidencia, el envío queda bloqueado. Informa qué buscaste. Solo una orden explícita del usuario permite otra ejecución, con `--attempt 2`.

## Rechazo de T3

Un error explícito, como `runtime_mode_escalation_denied`, no crea ejecutor. Muéstralo junto con la alternativa, si existe, y espera una orden. No pruebes con otro modelo, modo o permiso. Elegir otra ruta o modo da otro `requestId`; un modo distinto sobre el mismo trabajo, o repetir la misma ruta, necesita además `--attempt 2`, porque la reserva sigue en el registro.
