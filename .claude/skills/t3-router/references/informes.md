# Informes de un ejecutor

Las reglas permanentes y la preparación de [SKILL.md](../SKILL.md) siguen vigentes.

## Comprobar el origen de ejecutores y análisis

En modo `delegate`, `verify` comprueba el hilo padre y el informe llega por `task_status`. Lo que sigue es para hilos independientes y de análisis.

- Guarda en el orquestador la referencia de tarea o hallazgo, el identificador de solicitud y el `threadId`, `link` y `runId` devueltos por T3. Comparte el enlace real del hilo creado para poder recuperarlo después.
- Lee el primer mensaje **del hilo creado** con `t3_thread_read` y `afterPosition: -1`. Comprueba los datos de retorno de la cabecera contra el orquestador y la referencia guardada. Contrasta `delegatedFrom` si aparece. T3 puede omitirlo incluso cuando lo enviaste.
- Al recibir un informe, compara el `senderThreadId` del mensaje recibido en el orquestador con el ID del hilo creado. Si falta, confirma el informe leyendo directamente ese hilo y turno. El texto del informe y el título no prueban la identidad. Si hay discrepancias o falta evidencia, informa que el origen queda sin verificar y detén el reenvío de decisiones. Esta comprobación es independiente de `verify`, que comprueba la ruta.

## Informes y confirmaciones

- Como orquestador, revisa la entrega y las pruebas por el canal del modo elegido. En un hilo independiente, lee el hilo ejecutor. Procesa cada informe una sola vez por hilo y turno, aunque llegue por mensaje, aviso automático y lectura. En un hilo independiente el aviso automático solo cubre el primer turno y puede fallar. Si falta el informe, recupera la respuesta final y señala lo que no pudiste comprobar.
- Aplica primero el cierre que indique el anexo del proyecto, si existe. Comunica al usuario el resultado, los pendientes y las tareas nuevas con su evidencia. Agrupa las preguntas por tarea y usa el `link` de T3. No des por aprobada una propuesta del ejecutor ni crees tareas nuevas sin autorización. Sin pendientes ni instrucciones adicionales, termina sin enviar un acuse que reactive al ejecutor.
- Separa las decisiones del trabajo en curso de las propuestas de hallazgos, incluso si llegan juntas. Las aprobaciones de hallazgos solo autorizan analizar la referencia aprobada. Para un subagente, sigue «Lanzar un subagente» de [implementar.md](implementar.md) y conserva la asociación original al continuar. Solo para decisiones del trabajo en curso en hilo independiente, identifica la pregunta y el ejecutor por la asociación guardada y comprueba el hilo con `t3_thread_read`. Aplica la comprobación de origen anterior. Si la respuesta es ambigua, aclárala. Envía la decisión, incluso si es negativa o parcial, con `t3_thread_send` en modo `auto` al mismo `threadId` ejecutor. Indica qué continuar, qué omitir y qué sigue pendiente. No repitas `request` ni abras otro hilo. Si el envío falla, informa el bloqueo sin asumir que continuó.
- En un hilo independiente, espera el `runId` devuelto por cada envío con `t3_thread_wait`, lee el resultado con `t3_thread_read` y repite la revisión hasta cerrar los pendientes. La verificación del turno inicial no acredita los turnos posteriores.

## Cerrar el trabajo

Al aceptar, rechazar o abandonar una entrega, y antes de informar el cierre al usuario, registra su resultado. Vale para todos los modos. No cierres mientras queden correcciones o decisiones pendientes.

1. Escribe `resultado.json` solo con estos campos, a partir de lo que comprobaste y no de lo que declara el ejecutor:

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

   - `result`: `accepted`; `accepted-after-takeover`, si lo terminaste tú u otro; `rejected`; o `abandoned`.
   - `criteriaTotal` y `criteriaFirstPass`: criterios del plan, y cuántos comprobaste como cumplidos en la primera entrega declarada terminada.
   - `corrections`: turnos que pediste al ejecutor para corregir. Responder a una pregunta suya no cuenta.
   - `userInterventions`: mensajes del usuario necesarios para corregir o desbloquear después del lanzamiento. La orden inicial y la aceptación no cuentan.
   - `cause`: causa principal si hubo correcciones o no se aceptó: `executor`, `plan`, `environment` o `scope-change`. Si no, `none`.
2. Ejecuta `outcome --work <workId> --result resultado.json --log ~/.local/state/t3-router/registro.jsonl`. El `workId` está en `request.json` o en la salida de `verify`. Si `request.json` no lo trae, es su `clientRequestId`.
3. Con código 3 no se escribió nada: falta la reserva o ya hay un cierre distinto. Usa `--replace` solo para corregir ese cierre con evidencia nueva. Si el registro falla, informa el resultado igual y di que falta el cierre.

El cierre no libera la reserva ni autoriza otro envío.

**Avisos pendientes.** `outcomePending: true` en `verify`, o el aviso de `request`, indican trabajos terminados sin cierre. Regístralos solo si puedes comprobar el resultado en este hilo o leyendo el del ejecutor. Sin evidencia, no lo supongas: déjalo pendiente y díselo al usuario.
