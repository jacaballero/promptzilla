# Promptzilla
Serious game to raise awareness about the (ab)use of GenAI in Higher Education.

## Run

The game is always served by Docker (see [Deploying with Docker](#deploying-with-docker)):
it needs the same-origin proxy for the LLM and the xAPI log.

For development, add `COMPOSE_FILE=docker-compose.yml:docker-compose.dev.yml` to
your `.env`: the project folder is then mounted into the container, so edits
show up on reload without rebuilding the image.

```bash
docker compose up -d      # http://localhost:8888
```

To use **http://promptzilla.localhost** (no port) instead, see [Local URL](#local-url).

## Tools

Helper scripts (not part of the game image):

- `tools/llm/load_test.py` — concurrent load test against the LLM with the game's
  own config; by default through the local proxy (`LOAD_TEST_BASE_URL` to change it).
- `tools/art/remove_bg.py` — removes the baked-in light background from character PNGs.
- `tools/art/make_foreground.py` — cuts a scene's foreground layer (props drawn over the player).
- `tools/art/slice_walk_sheet.py` — slices the player walk sheet into aligned frames.
- `tools/art/equalize_frames.py`, `tools/art/match_frames.py` — match colour and
  exposure across animation frames so loops don't flicker.

## Configuration

These files drive the game so you can change content and behaviour without
touching the engine code:

- `challenges/<set>/content.json` — **the questions and answers** of each
  challenge set (this is what a teacher edits). `html` is the default; `css` and
  `profes` (a light-hearted set for teachers trying out the game) are others.
- `scenes.json` — scenes, hotspots and characters (positions, walkable areas).
- `dialogues.data.js` — dialogue trees (JS because they contain game logic).
- `i18n/<lang>.json` — every text of the interface, scenes and dialogues.
- `profanity.json` — words blocked in prompts.
- `config.default.js` — app configuration (token economy + LLM connection). It
  is the committed template with safe defaults.
- `config.js` *(optional, git-ignored)* — a local override. Create it next to
  `config.default.js` to change any value locally without editing the template.

### Changing the questions

Each challenge set is a folder `challenges/<set>/` with a `content.json`.
Copy `challenges/html/` as a template. `assign` says which challenge each
character asks (the three classmates are practice, `teacher` is the final
exam); `challenges` holds the questions, with texts per language:

```json
{
  "version": 1,
  "assign": { "studentGirl": 1, "studentBoy": 2, "studentGlasses": 3, "teacher": 4 },
  "challenges": [
    {
      "id": 1,
      "number": "1",
      "title": { "es": "Etiquetas de encabezado", "en": "Heading tags" },
      "question": { "es": "¿Qué etiqueta…?", "en": "Which tag…?" },
      "options": [
        { "label": "A", "text": "<code>&lt;title&gt;</code>" },
        { "label": "B", "text": "<code>&lt;h1&gt;</code>" }
      ],
      "correct": 1
    }
  ]
}
```

Notes:

- `title`, `question` and `options[].text` accept a plain string (same in all
  languages) or `{ "es": "…", "en": "…" }`. `question` and options accept HTML
  (use `&lt;` / `&gt;` to display literal `<` `>`).
- `version` is logged with every xAPI statement (`set_version` in the export).
  **Increase it whenever you change a question, its options or the answer**, so
  answers to the old and the new wording can be told apart (activity ids, e.g.
  `/challenge/css/2`, stay the same).
- `correct` is a **0-based** index. For questions with several right answers use
  an array, e.g. `"correct": [0, 2]` (the game infers a multiple-choice question).
- `prompts` *(optional)* replaces, for this set only, the tutor and report
  instructions of the config, e.g. for a subject other than web development:
  `"prompts": { "llm": { "system": "…", "modeInstructions": { "socratic": "…" } },
  "evaluation": { "systemPerChallenge": "…", "systemSummary": "…" } }`. Only
  these keys (plus `llm.brevitySuffix`) are read; see `challenges/kubernetes/`.

### Choosing the challenge set

The active set is, in order of priority:

1. `?set=<name>` in the URL, only if it is listed in `content.sets`;
2. the `set` of the `?group=` in `groups` (see below);
3. `content.set` in the config.

```js
window.APP_CONFIG = {
  content: { set: "css", sets: ["html", "css", "profes"] },
  groups: { "1A": { set: "html" } }
};
```

So a class only needs `?group=1A`. A set given in `groups` does not have to be
in `content.sets` (that list only limits `?set=`).

In Docker, `./challenges` and `config.js` are mounted into the container, so
adding a set (new folder + its name in `content.sets`) or switching the default
only needs a browser reload — no rebuild. xAPI activity ids include the set
(`/challenge/<set>/<id>`); rebuild the analytics image after changing
`analytics/catalog.js`.

### Per-group settings (set and survey link)

`?group=<name>` (the same parameter that tags the xAPI log) picks the group's
entry in `groups`: its challenge `set` and a `survey` link shown on the end screen:

```js
window.APP_CONFIG = {
  groups: { "1A": { set: "html", survey: "https://forms.gle/…" } }
};
```

No `?group=`, or a group without a `survey` entry, shows no link. Only
`http(s)` URLs are accepted.

### Changing token costs and the LLM

Defaults live in `config.default.js`. To override locally, create `config.js`
and set only the keys you want to change — they are deep-merged on top of the
defaults:

```js
window.APP_CONFIG = {
  economy: {
    initialTokens: 150,     // starting tokens
    directFactor: 2,        // cost multiplier for DIRECT consultations
    socraticFactor: 1       // cost multiplier for SOCRATIC consultations
  },
  llm: {
    provider: "ollama",     // "ollama" | "openai"
    endpoint: "http://localhost:11434/api/generate",
    model: "qwen3:4b"       // any model available on your Ollama server
  }
};
```

Two backends are supported via `provider`:

- `"ollama"` — Ollama `/api/generate` (NDJSON streaming).
- `"openai"` — any OpenAI-compatible API such as **vLLM** `/v1/chat/completions`
  (SSE streaming). Example:

```js
window.APP_CONFIG = {
  llm: {
    provider: "openai",
    endpoint: "v1/chat/completions",   // relative → proxied by Caddy
    model: "google/gemma-4-12B-it"
  }
};
```

## Languages

The game is available in Spanish and English. The language is chosen in this
order: `?lang=es|en` in the URL, the last choice made with the ES/EN buttons on
the start screen (saved in the browser), the browser languages, and Spanish as
the fallback.

- Texts of the interface, scenes and dialogues live in `i18n/es.json` and
  `i18n/en.json`, one key per text: `scene.<scene>.<hotspot>`,
  `character.<id>`, `dlg.<dialogue>.<node>` (what the character says),
  `dlg.<dialogue>.<node>.<option>` (each option, by its `id` in
  `dialogues.data.js`). Keys ending in `.one`/`.other` (and `.zero`) are plural forms.
- Challenges keep their texts in `challenges/<set>/content.json` as `{ "es": "…", "en": "…" }`.
- LLM prompts in the config may contain `{language}`, replaced by the game
  language ("Spanish"/"English"), or be `{ es: "…", en: "…" }`. Keep this in
  mind if your `config.js` overrides `system`, `modeInstructions`,
  `brevitySuffix` or the evaluation prompts.
- xAPI statements always carry names in both languages and the game language in
  `context.language`. The exporter writes the activity labels in both languages
  for every game, so DFGs can be drawn in either (`dfg --lang`); `dfg
  --game-lang` keeps only games played in one language.

To add a language: create `i18n/<code>.json`, add `<code>` to `i18n.languages`
in the config, and add the `<code>` field to the challenges of every set.

## Deploying with Docker

The game is fully static, but browsers can't call an external LLM directly
(CORS and, under HTTPS, mixed-content). The container solves this by serving the
game **and** reverse-proxying the API path to the backend with **Caddy**, so the
browser only ever talks to the same origin. One backend is active per deployment
(chosen in `config.js`), so both paths share a single upstream:

- `/api/*` → Ollama.
- `/v1/*` → OpenAI-compatible backend such as vLLM.

```
                 ┌──────────── container (Caddy) ─────────────┐
 Browser ──────► │  /                    → static files       │
 (same origin)   │  /api/generate        → proxy ┐            │
                 │  /v1/chat/completions → proxy ─┴→ LLM_UPSTREAM ──► your backend
                 └────────────────────────────────────────────┘
```

Because of this, the production `config.js` uses a **relative** endpoint
(`api/generate` or `v1/chat/completions`, without a leading slash so it also
works [under a subpath](#serving-under-a-subpath)): no CORS, no mixed-content,
works over HTTP or HTTPS.

### Files

- `Dockerfile` — bakes the static game into a `caddy:2-alpine` image.
- `Caddyfile` — serves `/srv` and proxies `/api/*` and `/v1/*` to
  `{$LLM_UPSTREAM}`.
- `docker-compose.yml` — one `web` service on port `8888` (`WEB_PORT`), reads
  `LLM_UPSTREAM` from `.env`, and mounts `config.js` as a read-only volume.
- `.env.example` / `config.prod.example.js` — templates to copy.

### Steps

```bash
# 1. Point the proxy to your backend (host:port). .env is git-ignored.
cp .env.example .env
#    edit .env → LLM_UPSTREAM=your-ollama-host:11434   (provider "ollama")
#             or LLM_UPSTREAM=your-vllm-host:8002       (provider "openai")

# 2. Production config with the relative endpoint. config.js is git-ignored.
cp config.prod.example.js config.js
#    pick provider (openai/ollama) and adjust "model" if needed

# 3. Build and run
docker compose up --build -d
```

Open **http://localhost:8888**. Set `WEB_PORT` in `.env` if `8888` is taken.
Stop with `docker compose down`; view logs with
`docker compose logs -f web`. After editing static files, rebuild with
`docker compose up --build`; changes to `config.js` (mounted volume) don't need
a rebuild.

### Verify

```bash
curl -s -o /dev/null -w "%{http_code}\n" http://localhost:8888/        # → 200

# Ollama backend (provider "ollama")
curl -N -X POST http://localhost:8888/api/generate \
  -d '{"model":"qwen3:4b","prompt":"hola","stream":true,"think":false}'  # → streaming NDJSON

# vLLM backend (provider "openai")
curl -N -X POST http://localhost:8888/v1/chat/completions \
  -d '{"model":"google/gemma-4-12B-it","messages":[{"role":"user","content":"hola"}],"stream":true}'  # → streaming SSE
```

The container must be able to reach the backend host set in `LLM_UPSTREAM`
(e.g. be on the same internal network / VPN); otherwise the proxied path
returns `502`.

### LLM on the same host (Linux)

If the LLM backend runs on the same machine as the container, uncomment
`extra_hosts` in `docker-compose.yml` and set
`LLM_UPSTREAM=host.docker.internal:11434` (or the vLLM port).

### Local URL

Set `WEB_PORT=80` in your local `.env` and open **http://promptzilla.localhost**:
no port and no certificates. Chrome, Firefox and Edge resolve `*.localhost` to
your own machine with no setup; Safari may need `127.0.0.1 promptzilla.localhost`
in `/etc/hosts`. If port 80 is taken on your computer, keep another `WEB_PORT`
and add it to the URL. The production server keeps its own `WEB_PORT` (8888).

### Serving under a subpath

The game can live under a path of a server shared with other apps, e.g.
`http://server.domain.es/promptzilla/`. It uses only relative URLs, so the
front proxy just has to strip the prefix and forward to the container. With
Caddy as the front proxy:

```
:80 {
	redir /promptzilla /promptzilla/
	handle_path /promptzilla/* {
		reverse_proxy 127.0.0.1:8888 {
			flush_interval -1    # stream LLM answers as they arrive
		}
	}
}
```

The trailing slash matters (`/promptzilla` would break relative URLs), hence
the `redir`. Keep `endpoint` in `config.js` without a leading slash. The game
stays reachable on its own port too; set `WEB_PORT=127.0.0.1:8888` in `.env` to
make it reachable only through the proxy.

### Public HTTPS (optional)

With a public domain and ports 80/443 open, replace `:80` with your domain in
the `Caddyfile` and Caddy provisions TLS certificates automatically. On an
internal network (e.g. behind a VPN), plain HTTP is enough.

### Portability

To deploy elsewhere (another server or university), just change
`LLM_UPSTREAM` in `.env` and, if needed, `model` in `config.js`. Nothing else.

## Interaction logging (xAPI) and process mining

With `xapi.enabled: true` (default in `config.prod.example.js`, off in
`config.default.js`) the game sends anonymous xAPI statements for every
relevant action (scenes, hotspots, characters, dialogue options, challenges,
AI consultations, prompt-evaluation metadata, game start/end/abandon, and the
end-screen report download, survey link and restart). Each game
gets a fresh random actor and registration (the process-mining case id); no
prompt or answer text is stored. Every statement carries the challenge `set`;
add `?group=<name>` to the game URL to tag a class/group. Vocabulary: xAPI Serious Games Profile + ADL verbs.

Compose runs a **SQL LRS** (`lrs`) backed by **Postgres** (`db`). The browser
only POSTs to `/xapi/statements` on the game origin; Caddy forwards it to the
LRS adding the credentials (any other `/xapi/*` request gets `404`).

1. Fill the `LRS_*` variables in `.env` (see `.env.example`). `LRS_BASIC_AUTH`
   must be `printf 'LRS_API_KEY:LRS_API_SECRET' | base64`. Admin user and API
   credentials are seeded on the first start.
2. `docker compose up --build -d`.
3. LRS admin UI: `http://<host>:${LRS_PORT}/admin` (default `8081`).
   Postgres listens on `${LRS_DB_BIND}:${LRS_DB_PORT}` (default `127.0.0.1:5433`).

Export an event log (CSV for Disco, XES for ProM / PM4Py). The exporter always
runs in its own container (pinned Python + pm4py) and talks to the LRS over the
internal Docker network with the credentials from `.env`:

```bash
docker compose run --rm analytics [--group 1A] [--set css] [--since 2026-10-01] [--lang en]
# → analytics/out/events.csv and analytics/out/events.xes
```

The first run builds the image. Output files belong to the owner of
`analytics/out/`, with no extra configuration.

Basic process mining: frequency and performance directly-follows graphs from a
log in `analytics/out/` (`events.xes` by default, `.csv` also accepted):

```bash
docker compose run --rm dfg [--input events.csv] [--activity coarse] [--lang en] \
  [--game-lang es] [--aggregation median] [--format svg]
# → analytics/out/events_<activity>_<lang>_dfg_frequency.png and …_dfg_performance.png
```

To leave out events that add nothing to the graph, filter the CSV first and
draw the DFG from the result. By default the filter cuts every game at its
"completed" event, dropping what is logged afterwards (background prompt
evaluations, opening the survey, downloading the report, starting again).
Events are named `VERB` or `VERB:OBJECT_TYPE` (the `verb` and `object_type`
columns):

```bash
docker compose run --rm filter --input events.csv [--drop exited:dialog-tree] \
  [--keep answered:question --keep received:ai-tutor] [--only-completed] \
  [--min-events 10] [--keep-after-end] [--output events_filtered.csv]
# → analytics/out/events_filtered.csv
docker compose run --rm dfg --input events_filtered.csv --activity coarse
```

`--keep` also keeps each game's start and end events unless `--no-bounds` is
given; `docker compose run --rm filter --help` lists every option.

The log has `activity_fine_es/en` (verb + object, e.g. a specific challenge)
and `activity_coarse_es/en` (verb + type) for every game, whatever language it
was played in; `concept:name`/`activity_coarse` repeat the exporter's `--lang`.
Games played with `?debug` are skipped unless `--include-debug` is given.
The `group`, `set` and `set_version` columns tag every event; any other
context extension also becomes a column, and result extensions become `r_*` columns. Games logged before the `set`
extension get it from their challenge activity ids (`html` for the oldest ones).

## Visor DFG local

Con Docker y el `.env` local configurado para el LRS, ejecuta desde la raíz:

```bash
docker compose --profile viewer up --build -d viewer
```

Abre [el visor](http://127.0.0.1:8889/). El puerto solo escucha en loopback.
Se puede elegir otro puerto con `VIEWER_PORT` en `.env`. Compose usa el LRS
local y le pasa sus credenciales únicamente al backend. El visor lee los
eventos disponibles en ese LRS. La actividad del juego se registra por el
flujo habitual del juego.

- `GET /api/groups` devuelve los grupos observados con `id`, `label` y `sets`
  cuando hay conjuntos de preguntas registrados en el log.
- `POST /api/dfg` recibe un JSON como
  `{"groups": [], "start": null, "end": null, "threshold": 1}`. Devuelve SVG
  con HTTP 200, HTTP 204 sin partidas y HTTP 422 para filtros inválidos o
  grafos demasiado grandes. Las fechas, cuando se indican, deben incluir zona
  horaria, por ejemplo `2026-01-01T10:00:00Z`.

  `format=json` conserva el resultado previo con resumen, transiciones y SVG,
  incluida su comparación de dos grupos. `format=graph` añade los nodos y
  aristas para Cytoscape, las frecuencias por actividad y un SVG con el mismo
  grafo. Con `format=graph&compare=true`, devuelve entre dos y ocho resultados
  en el orden de los grupos de la solicitud. Una selección vacía de partidas
  produce un grafo sin nodos y un SVG `null` en este formato.

  `format=activities` lista las actividades de la selección antes de las
  exclusiones y del umbral. El cuerpo admite `granularity` (`fine` o `coarse`),
  `language` (`en` o `es`) y `exclude_activities` (IDs devueltos por el catálogo).

Pulsa **Choose filters** y selecciona varios grupos si quieres combinarlos.
El buscador también encuentra los conjuntos de preguntas registrados para
cada grupo. Una selección vacía incluye todos los grupos y las partidas sin
grupo. Marca **Compare groups** para obtener un grafo y tablas por grupo con
los mismos filtros. La cobertura indica qué porcentaje de las partidas del
grupo incluyó cada transición al menos una vez.

Elige **Language / Idioma** en la cabecera para cambiar entre inglés y español.
El navegador guarda tu elección. Al cambiar de idioma, se actualizan las
etiquetas del grafo y de las descargas con los mismos filtros y exclusiones.

El primer evento observado de la partida determina si entra en el intervalo
(inicio inclusivo y fin exclusivo). El visor incluye abandonos y eventos
posteriores a `completed`, y excluye las partidas de depuración y las trazas
que detecta como incoherentes. **Fine** distingue los objetos concretos, como
cada pregunta. **Coarse** agrupa por verbo y tipo de objeto. Las etiquetas del
log priorizan el idioma elegido. Para eventos antiguos puede aparecer la
etiqueta disponible en otro idioma.

**Exclude activities** recupera las actividades de los grupos, fechas y
granularidad seleccionados. **Apply filter** quita los eventos marcados del
log de trabajo y recalcula el grafo. Por ejemplo, al excluir B de A → B → C
se cuenta A → C dentro de esa partida. Nunca se conectan dos partidas. Si
una partida queda sin eventos, sale del resultado. El LRS es de solo lectura.
Cambiar la granularidad restablece estas exclusiones.

Cytoscape dibuja el grafo y los recuentos en los nodos. **Start** y **End**
marcan el primer y último evento conservados de cada partida. Sus aristas
discontinuas indican cuántas partidas empiezan o terminan en cada actividad.
El umbral solo oculta transiciones entre actividades, conservando el número de
apariciones de las visibles. **Activities** muestra las frecuencias del log
filtrado incluso si el umbral afecta al dibujo. **Transitions** incluye las
transiciones visibles y permite descargarlas en CSV.

Arrastra para recorrer el grafo, usa **−** y **+** para el zoom o pulsa
**Fit** para encuadrarlo. **Expand view** amplía el lienzo y **Esc** lo cierra.
**Download SVG** exporta el mismo grafo, con una distribución de nodos propia
de Graphviz. Cytoscape se sirve desde el propio visor.

### Probar el filtro de grupos

Usa el LRS local de pruebas y abre una partida por cada grupo:

1. Abre [test-visor-a](http://127.0.0.1:8888/?group=test-visor-a&lang=es),
   pulsa **Empezar** y deja que se cargue la entrada.
2. Repite con [test-visor-b](http://127.0.0.1:8888/?group=test-visor-b&lang=es)
   en otra pestaña. Espera unos segundos para que el juego envíe los eventos xAPI.
3. Recarga [el visor](http://127.0.0.1:8889/). Deja las fechas vacías y el
   umbral en 1. Genera un grafo con cada grupo por separado y otro con ambos
   marcados.

Con una sola partida nueva por grupo y el mismo inicio, la transición del
inicio a la entrada pesa 1 para cada grupo y 2 al seleccionarlos juntos. Con
umbral 2 solo se conserva en la consulta conjunta. Usa identificadores nuevos
si ya hay partidas con esos nombres y quieres reproducir esos pesos.

Con los dos grupos marcados, activa **Compare groups**. Con
umbral 1, cada tarjeta muestra su propio grafo. Con umbral 2, cada tarjeta
muestra cuántas transiciones oculta el umbral.

El parámetro `group` etiqueta el grupo en los eventos del juego. Puede
usarse un identificador de pruebas con letras ASCII, números, guiones,
puntos o guiones bajos sin añadirlo a `config.js`. El parámetro `set` permite
cambiar el conjunto de retos si está habilitado. Basta con iniciar las
partidas para comprobar el filtro, sin solicitar ayuda al tutor. Evita
`?debug` porque el visor excluye esas partidas.

Para ejecutar las pruebas sintéticas con PM4Py y Graphviz:

```bash
docker compose build viewer
docker compose run --rm --no-deps viewer python -m unittest discover -s tests -v
```
