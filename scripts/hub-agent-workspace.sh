#!/usr/bin/env bash
# hub-agent workspace helper (ТЗ task-hub-worker-code-1, п.3).
#
# Root-owned helper: устанавливается в /usr/local/lib/hub-agent/workspace
# (root:root 0755) скриптом scripts/setup-code-agent.sh и вызывается воркером
# только так: sudo -n -u agent /usr/local/lib/hub-agent/workspace <cmd> ...
# Сам воркер git/npm внутри каталогов, доступных agent на запись, не запускает.
#
# Команды:
#   prepare <taskid> <base_sha>  чистый клон публичного репозитория в
#                                $WORK_ROOT/<taskid> на base_sha
#   collect <taskid> <base_sha>  бинарный diff всех изменений (новые файлы,
#                                правки, коммиты модели) от base_sha в stdout
#   cleanup <taskid>             удалить $WORK_ROOT/<taskid>
#
# Конфигурация: /etc/hub-agent/workspace.conf (root:root 0644), строки
# REPO_URL=... и WORK_ROOT=...; путь можно переопределить HUB_AGENT_WORKSPACE_CONF
# (для тестов). Переменные окружения REPO_URL/WORK_ROOT имеют приоритет.

set -euo pipefail

fail() {
  printf 'workspace helper: %s\n' "$*" >&2
  exit 2
}

CONF="${HUB_AGENT_WORKSPACE_CONF:-/etc/hub-agent/workspace.conf}"
CONF_REPO_URL=""
CONF_WORK_ROOT=""
if [[ -r "$CONF" ]]; then
  while IFS= read -r line || [[ -n "$line" ]]; do
    case "$line" in
      ''|'#'*) continue ;;
    esac
    key="${line%%=*}"
    val="${line#*=}"
    case "$key" in
      REPO_URL) CONF_REPO_URL="$val" ;;
      WORK_ROOT) CONF_WORK_ROOT="$val" ;;
    esac
  done < "$CONF"
fi
REPO_URL="${REPO_URL:-$CONF_REPO_URL}"
WORK_ROOT="${WORK_ROOT:-${CONF_WORK_ROOT:-/home/agent/work}}"
WORK_ROOT="${WORK_ROOT%/}"

# taskid: без "/", "..", ведущего "-", "@{", завершающей "." и ".lock".
check_taskid() {
  local t="${1:-}"
  [[ "$t" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] || fail "invalid taskid"
  [[ "$t" != *".."* ]] || fail "invalid taskid (..)"
  [[ "$t" != *"@{"* ]] || fail "invalid taskid (@{)"
  [[ "$t" != *. ]] || fail "invalid taskid (trailing dot)"
  [[ "$t" != *.lock ]] || fail "invalid taskid (.lock)"
}

check_sha() {
  local s="${1:-}"
  [[ "$s" =~ ^[0-9a-fA-F]{7,40}$ ]] || fail "invalid base_sha"
}

check_work_root() {
  [[ -n "$WORK_ROOT" ]] || fail "WORK_ROOT is empty"
  [[ "$WORK_ROOT" == /* ]] || fail "WORK_ROOT must be an absolute path"
}

# Безопасное окружение git: без системного/глобального конфига (его мог править
# agent в своём HOME), без хуков и fsmonitor, без интерактивных запросов.
export GIT_CONFIG_NOSYSTEM=1
export GIT_CONFIG_GLOBAL=/dev/null
export GIT_TERMINAL_PROMPT=0
export GIT_ASKPASS=
GIT=(git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.pager=cat)

cmd_prepare() {
  local taskid="${1:-}" base="${2:-}"
  check_taskid "$taskid"
  check_sha "$base"
  check_work_root
  [[ -n "$REPO_URL" ]] || fail "REPO_URL is not configured in $CONF"
  mkdir -p -- "$WORK_ROOT" 2>/dev/null || fail "cannot create WORK_ROOT"
  local dir="$WORK_ROOT/$taskid"
  rm -rf -- "$dir"
  "${GIT[@]}" clone --quiet -- "$REPO_URL" "$dir" >&2 || fail "git clone failed"
  "${GIT[@]}" -C "$dir" cat-file -e "${base}^{commit}" 2>/dev/null || fail "base_sha not found in repository"
  "${GIT[@]}" -C "$dir" checkout --quiet --detach --force "$base" >&2 || fail "git checkout base_sha failed"
  "${GIT[@]}" -C "$dir" clean -ffdx --quiet >&2 || fail "git clean failed"
}

cmd_collect() {
  local taskid="${1:-}" base="${2:-}"
  check_taskid "$taskid"
  check_sha "$base"
  check_work_root
  local dir="$WORK_ROOT/$taskid"
  [[ -d "$dir" ]] || fail "workspace not prepared"
  "${GIT[@]}" -C "$dir" cat-file -e "${base}^{commit}" 2>/dev/null || fail "base_sha not found in repository"
  # Новые (untracked) файлы помечаем intent-to-add, чтобы diff их включил.
  # Только по индексу, содержимое не исполняется; коммиты модели тоже попадают
  # в diff, т.к. сравниваем рабочее дерево с base_sha.
  "${GIT[@]}" -C "$dir" add --intent-to-add -- . >&2 || fail "git add --intent-to-add failed"
  "${GIT[@]}" -C "$dir" -c core.quotepath=false \
    diff --binary --no-renames --no-color --no-ext-diff --no-textconv "$base" -- \
    || fail "git diff failed"
}

cmd_cleanup() {
  local taskid="${1:-}"
  check_taskid "$taskid"
  check_work_root
  local dir="$WORK_ROOT/$taskid"
  rm -rf -- "$dir" >&2 || fail "rm failed"
}

cmd="${1:-}"
case "$cmd" in
  prepare)
    [[ $# -eq 3 ]] || fail "usage: workspace prepare <taskid> <base_sha>"
    cmd_prepare "$2" "$3"
    ;;
  collect)
    [[ $# -eq 3 ]] || fail "usage: workspace collect <taskid> <base_sha>"
    cmd_collect "$2" "$3"
    ;;
  cleanup)
    [[ $# -eq 2 ]] || fail "usage: workspace cleanup <taskid>"
    cmd_cleanup "$2"
    ;;
  *)
    fail "usage: workspace <prepare|collect|cleanup> ..."
    ;;
esac
