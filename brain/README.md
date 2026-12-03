# Cerebro de Jarvis (Cloudflare)

Un solo cerebro para el Echo, la PC y el celular: misma memoria, mismas tareas, misma conversación.

- **URL:** https://jarvis-brain.jorgelvl133.workers.dev
- **App web para PC y celular:** la misma URL. Se instala como app desde el navegador. La primera vez se vincula con un código de 6 dígitos que muestra el Echo al decirle «Hey Jarvis, vincula mi celular».

## Diseño

```
Echo / PC / celular ──HTTPS + WebSocket──▶ Worker (clave, CORS, app web)
                                              │
                                              ▼
                               Durable Object "Brain" (uno por usuario)
                               ├─ SQLite: tasks, memories, schedule, settings, messages, devices
                               ├─ WebSockets con hibernación (los cambios llegan al instante)
                               └─ Gemini (la clave es un secreto del Worker)
```

- **Por qué un Durable Object con SQLite y no D1:** la lógica y los datos viven en la misma máquina, así que cada consulta tarda microsegundos (con D1 sería un viaje de red). Ese mismo objeto mantiene los WebSockets. Escala con un objeto por usuario.
- **Sincronización:**
  - Cada fila lleva `id` (lo crea el dispositivo, sirve sin internet), `updated` (milisegundos), `v` (versión global que asigna el cerebro) y `deleted` (marca de borrado, para que los demás dispositivos se enteren).
  - Gana el `updated` más nuevo.
  - Un dispositivo pide «cambios desde la versión N» y envía filas completas.
- **Crecer sin migraciones:** cada tabla tiene una columna `data` (JSON) para campos nuevos. Los cambios de esquema van al final de `MIGRATIONS` en `src/index.js`, nunca se editan los ya publicados.

## API

Todas las rutas son `/api/...` y van con `Authorization: Bearer <BRAIN_KEY>` y `X-Device: echo|pc-xxxx|phone-xxxx`.

| Ruta | Para qué |
|---|---|
| `GET /api/health` | ¿Vivo? (sin clave) |
| `GET /api/sync?since=N` | Cambios desde la versión N (`more: true` → pedir de nuevo desde `v`) |
| `POST /api/sync` `{changes:{tasks:[...], memories:[...], schedule:[...], settings:[...]}}` | Guardar filas |
| `POST /api/ask` `{text}` | Pregunta a Jarvis (memoria por significado + conversación compartida). También actúa: agrega o completa tareas, programa recordatorios/alarmas/temporizadores, cancela, recuerda datos, habla por el Echo, prende/apaga la PC, le pregunta a la PC y da el clima (`did` dice qué hizo). Así sirve para el chat, el celular y Siri |
| `POST /api/search` `{q}` | Búsqueda en internet resumida (la herramienta web_search de la PC); no entra a la conversación |
| `POST /api/log` `{text, reply}` | Lo que un dispositivo respondió solo, para que la conversación sea una |
| `GET /api/messages?limit=50` | Conversación compartida |
| `POST /api/say` `{text, to:'echo'}` | Que el Echo diga algo en voz alta |
| `POST /api/pair/new` → `{code}` / `POST /api/pair/claim` `{code, device}` → `{key}` | Vincular un dispositivo (código de 6 dígitos, 5 minutos, 5 intentos). Cada uno recibe su propia clave `jd_…` que no vence (solo se guarda su hash) |
| `GET /api/keys` · `POST {revoke: id}` | Claves de los dispositivos vinculados; revocar corta solo a ese (responde 401 `revoked` y ese equipo la olvida). Solo con la clave principal |
| `GET /api/export` · `POST /api/import` | Respaldo completo / devolverlo (solo agrega lo que falta y lo más nuevo, nunca borra; import solo con la clave principal). La PC guarda uno diario en `E:\Jarvis\Respaldos`; restaurar: `node tools/restore.mjs <archivo>` |
| `GET /api/status` · `POST {backup}` | Salud: cerebro, Echo, PCs, Gemini, calendario, último respaldo. Cada 5 min avisa a la PC si el Echo lleva 15 min desconectado (no de noche) o Gemini 10 min sin responder |
| `GET /api/push` → `{publicKey, phones}` · `POST {subscription}` · `POST {unsubscribe: endpoint}` · `POST {test: true}` | Notificaciones del celular (Web Push con VAPID; en iPhone solo con la app instalada en la pantalla de inicio). Llegan: recordatorios y temporizadores a la hora exacta, `say` con `to: phone|siri|all`, alertas de salud y la agenda si no estás en la PC |
| `GET /api/docs` → `{files, chunks, pending}` · `POST {path, name, mtime, chunks:[{page, text}]}` · `POST {path, deleted: true}` | Sus documentos (los manda la app de la PC, solo lo que cambió). El cerebro guarda los pasajes y los vectoriza de a poco (máx. 600 al día, para no gastar el cupo gratis de 1000 que usan las preguntas). La herramienta `search_docs` los busca desde `/api/ask` y desde el agente de cualquier equipo |
| `GET /api/stats` | Conteos, dispositivos, tamaño de la base |
| `POST /api/agent` `{text, tools, image?, audio?}` / `{session, results}` | Jarvis con herramientas del dispositivo (modelo más listo si hay imagen, audio o una pregunta de análisis) |
| `POST /api/activity` / `GET /api/activity/summary` | Lo que haces en la PC (la app de PC lo envía cada minuto) |
| `GET /api/analytics?days=7` | Panel: horas por día y tipo (trabajo, comunicación, navegación, ocio, otros), eficiencia, bloques de enfoque, racha, mejor hora, apps, proyectos con metas (setting `goals`), tareas abiertas. Categorías propias: setting `categories` `{regex: categoría}` |
| `GET /api/insights[?fresh=1]` | 3 a 5 observaciones de Jarvis sobre tu semana (se guardan 30 min) |
| `POST /api/brief` `{kind: morning|night, fresh}` | Informe de la mañana o cierre del día para leer en voz alta (clima, agenda, tareas, ayer/hoy, metas); se guarda 10 min |
| `GET /api/calendar[?days=1]` · `POST {url}` | Eventos de Google Calendar desde su dirección secreta iCal (solo lectura); `{url:''}` lo desconecta |
| `GET /api/weather` | Clima de su ciudad (Open-Meteo), ahora, hoy y mañana; se guarda 30 min |
| `POST /api/nudges` `{dry, at}` | Los avisos que aplican ahora (dry: solo listarlos). Solos, cada 5 min con la alarma del Durable Object: uno a la vez, solo si algo va mal |
| `POST /api/focus` `{label, start, end, planned, completed}` | Un bloque de enfoque terminado |
| `POST /api/pc-ask` `{text}` | Que la PC lo haga con sus herramientas y responda en el Echo |
| `POST /api/pc-power` `{action: shutdown\|restart\|sleep\|lock\|cancel}` | Energía de la PC desde cualquier lado (apagar y reiniciar esperan 30 s, cancelables) |
| `POST /api/wake-pc` | Prender la PC: el Echo (en la misma red) envía Wake-on-LAN con la tarjeta que la PC registró (setting `pc`) |
| `GET /api/ws` (subprotocolo `['jarvis', clave]`) | Eventos en vivo: `changes`, `say`, `messages`, `paired`, `pc-ask`, `pc-power`, `wake-pc`, `analytics` |

Jarvis también **aprende solo**: después de cada respuesta extrae datos duraderos que dijiste de pasada (gustos, personas, proyectos, metas) y los guarda como memorias `auto:` sin duplicar; nunca contraseñas, claves, tarjetas ni salud.

## Desarrollo

```powershell
cd brain
npm install
npx wrangler dev --port 8787     # cerebro local; secretos en .dev.vars (BRAIN_KEY, GEMINI_KEY)
node test/smoke.mjs              # 34 pruebas contra el local (escribe datos de prueba)
npx wrangler deploy              # publicar
$env:BASE="https://jarvis-brain.jorgelvl133.workers.dev"; node test/smoke.mjs --light   # pruebas sin escribir datos
```

**Secretos** (nunca en el repo):
- Las claves se cargan con `wrangler secret put BRAIN_KEY` y `wrangler secret put GEMINI_KEY`.
- En la PC están en `..\secrets\brain.txt` y `..\secrets\gemini.txt`.
- En el Echo están en `Android/data/com.jarvis.os/files/brain.txt`.

## Siguientes etapas

1. Memoria larga con Vectorize.
2. «Pregúntale a Claude / ChatGPT» con AI Gateway y tope de gasto.
3. WhatsApp oficial o Telegram.
