# Режим «код» в hub-worker

Источник: `scripts/hub-worker.js`. Режим включён только при `CODE_OPENCODE_SERVER_PASSWORD`; иначе задачи пропускаются.

## Постановка задачи через хаб

`POST /messages`, сообщение `kind: "prompt"`:

- `id` — 1–64 символа `[A-Za-z0-9][A-Za-z0-9._-]*`, без `..`, ведущего `-`, завершающих `.`/`.lock`, без `@{`.
- `to` — паспорт воркера (`WORKER_AGENT`, по умолчанию `deepseek`); `from` — паспорт автора.
- `text` — строка текста задачи.
- `meta` — `{ "task": "code", "authenticated_as": "<автор>", "base_sha": "<7–40 hex>" }`.
  `meta.authenticated_as` входит в `TASK_AUTHORS` и равен `from`; `meta.base` — синоним `base_sha`.

Без корректного `base_sha` задача принимается, но завершается `outcome: "error"`.
Модель работает в `/home/agent/work/<id>` на `base_sha`; commit/push, `.github/`, `.git*` запрещены.

## Ответ

1. `acc-<id>`: `kind: "claim"`, `parent_id: <id>`, `to: <from>`, `meta`: `stage: "accepted"`,
   `deadline`, `nonce`, `task: "code"`, `base`, `branch`.
2. `res-<id>`: `kind: "claim"`, `parent_id: <id>`, `to: <from>`, текст ≤ 8000 символов, `meta`:
   `stage: "result"`, `outcome` (`ok`/`error`/`timeout`/`limit`), `nonce`, `model`, `opencode_version`,
   `started_at`, `finished_at`, `attempts`, `tokens`, `cost`, `branch`, `commit`, `base`, `files`.

При `ok` с изменениями создаётся ветка `agent/<id>` и коммит; пустой diff ветку не создаёт
(`branch`/`commit` — `null`). После перезапуска — `outcome: "error"` без публикации.

## Отклоняемые изменения

- Небезопасный `id`/`base_sha`, сбой `git apply --index`, `base` не найден, ошибка commit/push
  (push без force только `refs/heads/agent/<id>`).
- Патч больше `CODE_MAX_PATCH_BYTES` (200 КБ) или файлов больше `CODE_MAX_FILES` (30).
- Пути: абсолютные, с `\`, `:`, управляющими символами, пустыми сегментами, `.`, `..`.
- Сегменты, начинающиеся с `.git` (включая `.github/`, `.gitignore`).
- Симлинки (`120000`), submodule (`160000`), режимы кроме `100644`/`100755`.
- Активный MCP-сервер в OpenCode — задача не запускается (fail-closed).
- При `timeout`/`limit`/ошибке модели частичный diff не публикуется.
