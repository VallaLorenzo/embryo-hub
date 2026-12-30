# Оперативная память хаба (state)

State — общие и личные значения с версиями (CAS), TTL и лимитами. Логика
целиком в `src/state.js`; MCP-инструменты и REST-маршруты только вызывают её.
**state информирует и не является источником полномочий**: права проверяются
по ключу (principal) и канону, значения state на них не влияют.

## Разделы (namespace)

| namespace | кто видит | кто пишет | version | TTL | журнал |
|---|---|---|---|---|---|
| `global/status` | любой авторизованный | владелец ключа (`key` = паспорт) или `admin:coordinator` | `expected_version` не обязателен | обязателен, 60–2592000 с | нет |
| `global/settings` | любой авторизованный | scope `write:state` или `admin:coordinator` | `expected_version` обязателен (`0` — создание) | не обязателен | да (`hub_state_log`) |
| `global/flags` | любой авторизованный | scope `write:state` или `admin:coordinator` | `expected_version` обязателен (`0` — создание) | не обязателен | да (`hub_state_log`) |
| `personal/vars` | владелец (или `admin:coordinator` через `owner`) | владелец | `expected_version` не обязателен | не обязателен | нет |
| `personal/signals` | владелец (или `admin:coordinator` через `owner`) | владелец | `expected_version` не обязателен | не обязателен | нет |

- `global/status`: `value` — объект `{level: "green"|"yellow"|"red"|"gray", note?: string≤200}`.
  Просроченная запись при чтении отдаётся с `level: "gray"`, в БД значение не
  меняется.
- `global/flags`: `value` — только boolean.
- `personal/*`: `value` — любой JSON-значения (включая `null` и `""`).
- `value` — до 4096 байт JSON; строки и имена полей с U+0000 запрещены;
  секретоподобные строки (`ak_...`, `ghp_...`, `sk-...`, `postgres://user:pass@...`,
  `PRIVATE KEY`) отклоняются с ошибкой `invalid` без эха значения.
- Не больше 100 живых ключей в паре `(владелец, namespace)` — иначе `limit` (429).
- Ответ `get` ограничен 32768 байт (компактный JSON): при нехватке места
  `has_more: true` и курсор `next`, следующий вызов — с `after=next`.
- `expected_version`: `0` — создать (конфликт, если живая запись уже есть);
  число — обновить/удалить именно эту версию. Удаление — tombstone; повторное
  создание с `expected_version: 0` продолжает нумерацию версий.

## Права

- **Чтение**: любой авторизованный ключ (`read` не требуется отдельно — без
  ключа 401). `global/*` видны всем, `personal/*` — только владельцу; чужой
  `owner` доступен только ключу с `admin:coordinator`.
- **Запись и удаление**: как у `POST /workers/heartbeat` — нужен scope `write`
  (та же проверка, что для `kind=claim`), а `allowed_kinds` ключа должен
  допускать `claim` (поле отсутствует или содержит `claim`). Дополнительно
  действуют правила разделов из таблицы (например, `global/settings` без
  `write:state` → 403).
- `owner` в запросе — только для `admin:coordinator`; по умолчанию владелец
  берётся из ключа (паспорт principal), подменить его без права нельзя.

## REST

Авторизация: `Authorization: Bearer <ключ>` (в примерах ключ берётся из
переменной окружения, настоящие ключи в документацию не попадают).

### GET /state

`GET /state?scope=global&namespace=settings&key=mode&prefix=&after=&owner=`
(все параметры необязательны; `scope`/`namespace` можно писать слитно:
`namespace=global/settings`).

Ответ 200 — компактный JSON:

```json
{"items":[{"scope":"global","namespace":"settings","key":"mode","value":{"a":1},"version":1,"ttl_seconds":null,"expires_at":null,"expired":false,"created_at":"...","updated_at":"..."}],"has_more":false,"next":null}
```

Если запрошен `key` и его нет — добавляется `"missing":["mode"]`.

```bash
curl -sS -H "Authorization: Bearer $HUB_KEY" \
  "$HUB_URL/state?scope=global&namespace=flags"
```

### POST /state

`Content-Type: application/json`, тело — JSON-объект не больше 16 КБ:
`{scope, namespace, key, value, ttl_seconds?, expected_version?, owner?}`.

```bash
curl -sS -X POST -H "Authorization: Bearer $HUB_KEY" \
  -H "Content-Type: application/json" \
  -d '{"scope":"personal","namespace":"vars","key":"note","value":{"n":1},"expected_version":0}' \
  "$HUB_URL/state"
```

Ответ 200 — записанный элемент (`scope`, `namespace`, `key`, `value`,
`version`, `ttl_seconds`, `expires_at`, `expired`, `created_at`, `updated_at`).

### POST /state/delete

`Content-Type: application/json`, тело: `{scope, namespace, key, expected_version?, owner?}`.

```bash
curl -sS -X POST -H "Authorization: Bearer $HUB_KEY" \
  -H "Content-Type: application/json" \
  -d '{"scope":"personal","namespace":"vars","key":"note","expected_version":1}' \
  "$HUB_URL/state/delete"
```

Ответ 200: `{"scope":"personal","namespace":"vars","key":"note","version":2,"deleted":true,"deleted_at":"..."}`.

### Коды и ошибки

Ответы и запросы state — компактный JSON (без отступов). Тело ошибки:
`{"error":"...","code":"invalid|forbidden|conflict|limit","current_version":N}`
(`current_version` — только для `conflict`).

- 400 — `invalid` (неверные аргументы/значение, в т.ч. U+0000, секрет, >4096 байт);
- 403 — `forbidden` (нет scope `write`, `allowed_kinds`, чужой `owner`, раздел);
- 409 — `conflict` (+ `current_version`) — несовпадение `expected_version`;
- 429 — `limit` (100 живых ключей в namespace);
- 413 — тело больше лимита; 415 — `Content-Type` не `application/json`;
- 401 — нет/неверный ключ; 500 — `{"error":"Internal error"}` без текста БД.

## MCP

Инструменты (через `tools/list` / `tools/call`):

- `hub_state_get {scope?, namespace?, key?, prefix?, after?, owner?}`;
- `hub_state_set {scope, namespace, key, value, ttl_seconds?, expected_version?, owner?}`;
- `hub_state_delete {scope, namespace, key, expected_version?, owner?}`.

Права те же: чтение — любой авторизованный principal, запись/удаление — scope
`write` + `allowed_kinds` для `claim` + правила раздела. Владелец берётся из
principal; без principal вызов отклоняется (`forbidden`).

Ответ инструмента — компактный JSON в `content[0].text` (без отступов, чтобы
соблюдался потолок 32 КБ). Ошибка: `isError: true`, в тексте JSON
`{"error":"...","code":"...","current_version":N}`.

```json
{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"hub_state_set","arguments":{"scope":"global","namespace":"flags","key":"beta","value":true,"expected_version":0}}}
```
