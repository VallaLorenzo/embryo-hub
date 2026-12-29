# Автослияние одобренных веток (этап 2)

Воркер `scripts/hub-worker.js` сам сливает ветку `agent/<taskid>` в `master`
после одобрения ревьюера. Логика находится в `scripts/hub-merge.js` и
подключается к циклу воркера; рабочий режим и режим `code` не меняются.
По умолчанию автослияние **выключено**.

## Включение, выключение, статус

```bash
node scripts/hub-merge.js --status
node scripts/hub-merge.js --on
node scripts/hub-merge.js --off
```

Состояние и очередь исходов хранятся в `CODE_STATE_DIR` (по умолчанию
`~/.local/state/hub-worker`): `merge-state.json`, `merge-enabled`,
`merge-confirm.json`. Файлы создаются с правами, недоступными
пользователю `agent`. Перезапуск воркера не приводит к повторному
слиянию, опросу, откату или отправке отчёта. Выключатель проверяется
непосредственно перед каждым push в `master`.

## Одобрение

Принимается `critique` с `meta.verdict = "approve"` и полным 40-символьным
`meta.commit`, ответом (`parent_id`) на `res-` code-задачи. Автор
(`meta.authenticated_as`) должен входить в `MERGE_REVIEWERS` (по умолчанию
`claude`), совпадать с `from` и не быть самим воркером. `meta.commit`
должен совпадать с коммитом результата и головой `agent/<taskid>` на
`origin`. Более поздний `reject` того же ревьюера отменяет одобрение.

## Защищённые пути и подтверждение

Защищённые пути определяются по фактическому diff (`git diff --no-renames`),
а не по `meta.files`: `scripts/**`, `src/auth.js`, `src/server.js`,
`src/mcp.js`, `package.json`, `package-lock.json`, `.github/**`, `.git*`,
`render.yaml`, `Dockerfile`. Список можно дополнить переменными
`MERGE_PROTECTED_PATHS`, `MERGE_PROTECTED_PATHS_EXTRA` или
`MERGE_PROTECTED_EXTRA`; сократить базовый список нельзя.

Если затронут защищённый путь, задача ждёт подтверждения, выданного только
с машины (из хаба подтверждение не принимается):

```bash
node scripts/hub-merge.js --confirm <taskid> <full-40-sha>
```

## Проверка и слияние

Кандидат собирается в отдельном клоне (`merge-work/repo`) поверх текущего
`origin/master` через `git merge --no-ff`; конфликт означает отказ.
Кандидат пушится в `refs/heads/merge/<taskid>` без force. Затем воркер
читает публичный `GET /repos/{owner}/{repo}/commits/{sha}/check-runs` и
ждёт check с именем `test` от приложения `github-actions`,
`status=completed`, `conclusion=success` для sha кандидата. Опрос — не чаще
раза в 2 минуты и только при ожидающем кандидате; 30 минут без результата
означают отказ; отсутствие check успехом не считается.

После успешных тестов `master` переводится fast-forward ровно на
проверенный sha. Если push отклонён из-за ухода `master`, кандидат
пересобирается и заново проходит тесты (не более `MERGE_MAX_REBUILDS`,
по умолчанию 3 раза). После успеха или отказа ветка `merge/<taskid>`
удаляется. Все git-операции выполняются с `core.hooksPath=/dev/null`, тем
же deploy key и без `--force`; код из веток не запускается.

## Деплой и откат

После слияния воркер опрашивает `HEALTH_URL` (по умолчанию
`<HUB_URL>/health`) до `MERGE_DEPLOY_TIMEOUT_MS` (15 минут) и ждёт
`ok=true` и `commit`, равный новому sha. При неудаче воркер один раз
создаёт revert-коммит слияния поверх `master` и пушит его без force, затем
выключает автослияние и сообщает об откате. Если `master` уже ушёл дальше,
откат не выполняется: автослияние выключается, отчёт помечается как
`rollback-skipped`.

## Отчёты в хаб

Каждый исход (`merged`, отказ с причиной, ожидание подтверждения, откат)
публикуется один раз в `topic="merges"` ответом на одобрение с
`kind="claim"`; неотправленные исходы сохраняются и досылаются позже.

## Переменные окружения

Основные: `HUB_URL`, `HUB_API_KEY`, `WORKER_AGENT`, `CODE_STATE_DIR`,
`CODE_REPO_URL`, `CODE_REPO_PUSH_URL`, `CODE_DEPLOY_KEY_FILE`,
`MERGE_REVIEWERS`, `MERGE_GITHUB_REPO`, `MERGE_GITHUB_API_URL`,
`HEALTH_URL`, `MERGE_CHECK_INTERVAL_MS`, `MERGE_TEST_TIMEOUT_MS`,
`MERGE_DEPLOY_TIMEOUT_MS`, `MERGE_HEALTH_INTERVAL_MS`,
`MERGE_MAX_REBUILDS`, `MERGE_PROTECTED_PATHS`.
