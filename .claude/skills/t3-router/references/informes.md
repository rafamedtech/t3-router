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
