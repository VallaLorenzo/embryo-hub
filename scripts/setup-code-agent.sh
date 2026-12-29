#!/usr/bin/env bash
# setup-code-agent.sh — идемпотентная установка режима «код» hub-worker.
# ТЗ task-hub-worker-code-1, п.6 (+ дополнение add1).
#
# Запуск от root:
#   sudo REPO_URL=https://github.com/OWNER/REPO.git bash scripts/setup-code-agent.sh
#
# Что делает (повторный запуск безопасен: существующие ключи, пароли и
# пользователи переиспользуются, файлы перезаписываются только при изменении):
#   1. создаёт пользователя agent (без sudo; ключей хаба/GitHub у него нет);
#   2. ставит root-owned helper /usr/local/lib/hub-agent/workspace
#      (scripts/hub-agent-workspace.sh) и /etc/hub-agent/workspace.conf;
#   3. добавляет правило sudoers только на helper (с проверкой visudo -cf);
#   4. создаёт deploy key в файле, доступном только воркеру (CODE_STATE_DIR);
#   5. ставит и запускает systemd-службу agent-opencode (opencode serve
#      127.0.0.1:4098 под пользователем agent, HOME=agent, без MCP-конфига);
#   6. обновляет только переменные CODE_* в worker.env (секреты не печатает);
#   7. печатает публичный deploy key и напоминания (deploy key с правом записи;
#      запретить force push и удаление master — обычный push в master разрешён).
#
# Переменные (опциональны, кроме REPO_URL):
#   REPO_URL          публичный https-URL (клон для agent)
#   PUSH_URL          ssh-URL для push (по умолчанию git@github.com:OWNER/REPO.git)
#   AGENT_USER        пользователь модели (по умолчанию agent)
#   WORKER_USER       пользователь воркера (по умолчанию из User= службы hub-worker;
#                     если службы/поля нет — задайте явно; root — не создавать)
#   WORKER_ENV_FILE   файл переменных воркера (по умолчанию из EnvironmentFile= службы
#                     hub-worker; если не определить — задайте явно)
#   CODE_TASK_TIMEOUT секунд на код-задачу (существующее значение в worker.env
#                     сохраняется; по умолчанию 3600)
#   CODE_STATE_DIR    каталог состояния воркера, ключ/known_hosts (по умолчанию /var/lib/hub-worker)
#   CODE_MODEL        модель (по умолчанию opencode/deepseek-v4.1-flash-free)
#   WORK_ROOT         каталог рабочих копий agent (по умолчанию /home/agent/work)
#   OPENCODE_PORT     порт code-сервера (по умолчанию 4098)
#   OPENCODE_BIN      путь к opencode (по умолчанию из PATH)

set -euo pipefail

die() { printf 'setup-code-agent: %s\n' "$*" >&2; exit 1; }
say() { printf '[setup-code-agent] %s\n' "$*"; }

# Публичный https-URL GitHub -> ssh-URL для push. В bash ERE нет нежадных
# квантификаторов, поэтому .git снимаем явно (иначе получалось .git.git).
derive_push_url() { # https://github.com/OWNER/REPO[.git]
  local url="${1%/}"
  [[ "$url" =~ ^https://github\.com/([^/]+)/([^/]+)$ ]] || return 1
  printf 'git@github.com:%s/%s.git\n' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]%.git}"
}

get_env_value() { # file key
  [[ -f "$1" ]] || return 0
  grep -E "^$2=" "$1" 2>/dev/null | tail -n 1 | cut -d= -f2- || true
}

# Уже заданное в worker.env значение CODE_TASK_TIMEOUT сохраняется; иначе
# CODE_TASK_TIMEOUT из окружения; иначе 3600 (в воркере то же умолчание).
effective_task_timeout() { # env-file
  local v=""
  v="$(get_env_value "${1:-}" CODE_TASK_TIMEOUT)"
  if [[ -z "$v" ]]; then v="${CODE_TASK_TIMEOUT:-3600}"; fi
  printf '%s\n' "$v"
}

# Тестовые режимы (без root, без изменений в системе): печатают вычисленное.
if [[ "${1:-}" == "--print-push-url" ]]; then
  [[ $# -eq 2 ]] || die "использование: $0 --print-push-url https://github.com/OWNER/REPO[.git]"
  [[ "$2" =~ ^https://github\.com/ ]] || die "ожидается https://github.com/OWNER/REPO[.git]"
  derive_push_url "$2" || die "не удалось вывести PUSH_URL из $2"
  exit 0
fi
if [[ "${1:-}" == "--print-task-timeout" ]]; then
  [[ $# -eq 2 ]] || die "использование: $0 --print-task-timeout <worker.env>"
  effective_task_timeout "$2"
  exit 0
fi

[[ "$(id -u)" -eq 0 ]] || die "запустите от root (sudo)"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HELPER_SRC="$SCRIPT_DIR/hub-agent-workspace.sh"
[[ -r "$HELPER_SRC" ]] || die "не найден $HELPER_SRC"

for cmd in git useradd install visudo systemctl ssh-keygen sudo; do
  command -v "$cmd" >/dev/null 2>&1 || die "нужна команда: $cmd"
done

AGENT_USER="${AGENT_USER:-agent}"

# Пользователь воркера и worker.env: явные параметры, иначе из установленной
# службы hub-worker (User= и EnvironmentFile=). Не определили — ошибка, чтобы
# не создать второй worker.env, который служба не читает.
WORKER_USER="${WORKER_USER:-}"
WORKER_ENV_FILE="${WORKER_ENV_FILE:-}"
if [[ -z "$WORKER_USER" || -z "$WORKER_ENV_FILE" ]]; then
  WORKER_UNIT_TEXT="$(systemctl cat hub-worker.service 2>/dev/null || systemctl cat hub-worker 2>/dev/null || true)"
  if [[ -z "$WORKER_UNIT_TEXT" ]]; then
    for unit_path in /etc/systemd/system/hub-worker.service /lib/systemd/system/hub-worker.service /usr/lib/systemd/system/hub-worker.service; do
      if [[ -f "$unit_path" ]]; then WORKER_UNIT_TEXT="$(cat "$unit_path")"; break; fi
    done
  fi
  if [[ -z "$WORKER_USER" ]]; then
    WORKER_USER="$(printf '%s\n' "$WORKER_UNIT_TEXT" | sed -n 's/^[[:space:]]*User[[:space:]]*=[[:space:]]*//p' | head -n 1 | tr -d "\"'" | tr -d '[:space:]')"
  fi
  if [[ -z "$WORKER_ENV_FILE" ]]; then
    unit_env="$(printf '%s\n' "$WORKER_UNIT_TEXT" | sed -n 's/^[[:space:]]*EnvironmentFile[[:space:]]*=[[:space:]]*//p' | head -n 1)"
    unit_env="${unit_env#-}"
    WORKER_ENV_FILE="$(printf '%s' "$unit_env" | tr -d "\"'" | sed 's/[[:space:]].*$//')"
  fi
fi
[[ -n "$WORKER_USER" ]] || die "не удалось определить User службы hub-worker; задайте WORKER_USER"
[[ -n "$WORKER_ENV_FILE" ]] || die "не удалось определить EnvironmentFile службы hub-worker; задайте WORKER_ENV_FILE"

CODE_STATE_DIR="${CODE_STATE_DIR:-/var/lib/hub-worker}"
CODE_MODEL="${CODE_MODEL:-opencode/deepseek-v4.1-flash-free}"
OPENCODE_PORT="${OPENCODE_PORT:-4098}"
OPENCODE_BIN="${OPENCODE_BIN:-$(command -v opencode || true)}"
[[ -n "$OPENCODE_BIN" ]] || die "opencode не найден в PATH; задайте OPENCODE_BIN"
OPENCODE_BIN="$(readlink -f "$OPENCODE_BIN" 2>/dev/null || printf '%s' "$OPENCODE_BIN")"
[[ -x "$OPENCODE_BIN" ]] || die "opencode не исполняемый: $OPENCODE_BIN"

# REPO_URL: из окружения или из git-remote текущего репозитория (без секретов).
if [[ -z "${REPO_URL:-}" ]]; then
  REPO_URL="$(git -C "$SCRIPT_DIR/.." config --get remote.origin.url 2>/dev/null || true)"
fi
[[ -n "${REPO_URL:-}" ]] || die "задайте REPO_URL (публичный https-URL репозитория)"
case "$REPO_URL" in
  https://*) ;;
  *) die "REPO_URL должен быть публичным https:// URL без секретов" ;;
esac
if printf '%s' "$REPO_URL" | grep -Eq '://[^/@]+@'; then
  die "REPO_URL содержит учётные данные; передайте публичный URL без токена"
fi
REPO_URL="${REPO_URL%/}"

if [[ -z "${PUSH_URL:-}" ]]; then
  PUSH_URL="$(derive_push_url "$REPO_URL")" || die "не удалось вывести PUSH_URL из REPO_URL; задайте PUSH_URL=git@github.com:OWNER/REPO.git"
fi
case "$PUSH_URL" in
  git@*|ssh://*) ;;
  *) die "PUSH_URL должен быть ssh (git@github.com:OWNER/REPO.git)" ;;
esac

WORK_ROOT="${WORK_ROOT:-/home/agent/work}"
case "$WORK_ROOT" in
  /*) ;;
  *) die "WORK_ROOT должен быть абсолютным путём" ;;
esac
for v in WORK_ROOT WORKER_ENV_FILE CODE_STATE_DIR REPO_URL PUSH_URL OPENCODE_BIN CODE_MODEL; do
  if printf '%s' "${!v}" | grep -q '[[:space:]]'; then
    die "$v не должен содержать пробелы (формат worker.env KEY=VALUE)"
  fi
done
AGENT_HOME="$(getent passwd "$AGENT_USER" 2>/dev/null | cut -d: -f6 || true)"
if ! id -u "$AGENT_USER" >/dev/null 2>&1; then
  say "создаю пользователя $AGENT_USER"
  useradd --create-home --shell /bin/bash "$AGENT_USER" || die "useradd $AGENT_USER не удался"
  AGENT_HOME="$(getent passwd "$AGENT_USER" | cut -d: -f6)"
fi
[[ -n "$AGENT_HOME" && -d "$AGENT_HOME" ]] || die "нет домашнего каталога у $AGENT_USER"
AGENT_GROUP="$(id -gn "$AGENT_USER")"

if [[ "$WORKER_USER" != "root" ]] && ! id -u "$WORKER_USER" >/dev/null 2>&1; then
  say "создаю системного пользователя $WORKER_USER"
  useradd --system --no-create-home --shell /usr/sbin/nologin "$WORKER_USER" 2>/dev/null \
    || useradd --system --no-create-home --shell /sbin/nologin "$WORKER_USER" \
    || die "useradd $WORKER_USER не удался"
fi
WORKER_GROUP="$(id -gn "$WORKER_USER")"

# --- 1. Helper (root-owned, только он в sudoers для agent) ---
install -d -o root -g root -m 0755 /usr/local/lib/hub-agent
install -o root -g root -m 0755 "$HELPER_SRC" /usr/local/lib/hub-agent/workspace
say "helper установлен: /usr/local/lib/hub-agent/workspace"

# --- 2. Конфиг helper и рабочий каталог agent ---
install -d -o root -g root -m 0755 /etc/hub-agent
CONF_TMP="$(mktemp)"
printf 'REPO_URL=%s\nWORK_ROOT=%s\n' "$REPO_URL" "$WORK_ROOT" > "$CONF_TMP"
chmod 0644 "$CONF_TMP"
if [[ ! -f /etc/hub-agent/workspace.conf ]] || ! cmp -s "$CONF_TMP" /etc/hub-agent/workspace.conf; then
  install -o root -g root -m 0644 "$CONF_TMP" /etc/hub-agent/workspace.conf
fi
rm -f "$CONF_TMP"
install -d -o "$AGENT_USER" -g "$AGENT_GROUP" -m 0700 "$WORK_ROOT"
say "рабочий каталог agent: $WORK_ROOT"

# --- 3. sudoers: только helper, с проверкой visudo -cf до установки ---
if [[ "$WORKER_USER" != "root" ]]; then
  SUDOERS_FILE="/etc/sudoers.d/hub-agent-workspace"
  SUDO_RULE="$WORKER_USER ALL=($AGENT_USER) NOPASSWD: /usr/local/lib/hub-agent/workspace"
  TMP_SUDO="$(mktemp)"
  printf '%s\n' "$SUDO_RULE" > "$TMP_SUDO"
  chmod 0440 "$TMP_SUDO"
  visudo -cf "$TMP_SUDO" >/dev/null || { rm -f "$TMP_SUDO"; die "visudo -cf отклонил правило sudoers"; }
  if [[ ! -f "$SUDOERS_FILE" ]] || ! cmp -s "$TMP_SUDO" "$SUDOERS_FILE"; then
    install -o root -g root -m 0440 "$TMP_SUDO" "$SUDOERS_FILE"
  fi
  rm -f "$TMP_SUDO"
  visudo -c >/dev/null || die "visudo -c: итоговый sudoers некорректен"
  say "sudoers: $WORKER_USER может запускать helper как $AGENT_USER (только этот файл)"
else
  say "WORKER_USER=root: правило sudoers не требуется"
fi

# --- 4. Deploy key (только воркеру) и known_hosts ---
install -d -o "$WORKER_USER" -g "$WORKER_GROUP" -m 0700 "$CODE_STATE_DIR"
DEPLOY_KEY="$CODE_STATE_DIR/deploy_key"
if [[ ! -f "$DEPLOY_KEY" ]]; then
  ssh-keygen -q -t ed25519 -N "" -C "hub-worker deploy key" -f "$DEPLOY_KEY" || die "ssh-keygen не удался"
  say "создан deploy key: $DEPLOY_KEY"
else
  say "использую существующий deploy key: $DEPLOY_KEY"
fi
chown "$WORKER_USER:$WORKER_GROUP" "$DEPLOY_KEY" "$DEPLOY_KEY.pub"
chmod 0600 "$DEPLOY_KEY"
chmod 0644 "$DEPLOY_KEY.pub"
KNOWN_HOSTS="$CODE_STATE_DIR/known_hosts"
if ! grep -q 'github.com' "$KNOWN_HOSTS" 2>/dev/null; then
  if command -v ssh-keyscan >/dev/null 2>&1; then
    ssh-keyscan -t ed25519 github.com >> "$KNOWN_HOSTS" 2>/dev/null || true
  fi
  [[ -f "$KNOWN_HOSTS" ]] || : > "$KNOWN_HOSTS"
  chown "$WORKER_USER:$WORKER_GROUP" "$KNOWN_HOSTS"
  chmod 0600 "$KNOWN_HOSTS"
fi

# --- 5. Пароль code-сервера (не печатается) ---
AGENT_OC_ENV="/etc/hub-agent/agent-opencode.env"
OC_PASSWORD="$(get_env_value "$WORKER_ENV_FILE" CODE_OPENCODE_SERVER_PASSWORD)"
if [[ -z "$OC_PASSWORD" ]]; then
  OC_PASSWORD="$(get_env_value "$AGENT_OC_ENV" OPENCODE_SERVER_PASSWORD)"
fi
if [[ -z "$OC_PASSWORD" ]]; then
  OC_PASSWORD="$(openssl rand -hex 24 2>/dev/null || head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  say "сгенерирован пароль code-сервера (не выводится)"
else
  say "использую существующий пароль code-сервера (не выводится)"
fi

ENV_TMP="$(mktemp)"
printf 'HOME=%s\nOPENCODE_SERVER_PASSWORD=%s\n' "$AGENT_HOME" "$OC_PASSWORD" > "$ENV_TMP"
chmod 0600 "$ENV_TMP"
OC_ENV_CHANGED=0
if [[ ! -f "$AGENT_OC_ENV" ]] || ! cmp -s "$ENV_TMP" "$AGENT_OC_ENV"; then
  install -o root -g root -m 0600 "$ENV_TMP" "$AGENT_OC_ENV"
  OC_ENV_CHANGED=1
fi
rm -f "$ENV_TMP"

# --- 6. systemd-служба agent-opencode ---
UNIT_FILE="/etc/systemd/system/agent-opencode.service"
UNIT_TMP="$(mktemp)"
cat > "$UNIT_TMP" <<EOF
[Unit]
Description=OpenCode server for hub-worker code tasks ($AGENT_USER, 127.0.0.1:$OPENCODE_PORT)
After=network.target

[Service]
Type=simple
User=$AGENT_USER
Group=$AGENT_GROUP
EnvironmentFile=$AGENT_OC_ENV
WorkingDirectory=$AGENT_HOME
ExecStart=$OPENCODE_BIN serve --hostname 127.0.0.1 --port $OPENCODE_PORT
Restart=on-failure
RestartSec=3
# Убивать всю группу процессов службы (в т.ч. фоновые процессы модели).
KillMode=control-group

[Install]
WantedBy=multi-user.target
EOF
chmod 0644 "$UNIT_TMP"
UNIT_CHANGED=0
if [[ ! -f "$UNIT_FILE" ]] || ! cmp -s "$UNIT_TMP" "$UNIT_FILE"; then
  install -o root -g root -m 0644 "$UNIT_TMP" "$UNIT_FILE"
  UNIT_CHANGED=1
fi
rm -f "$UNIT_TMP"

systemctl daemon-reload || die "systemctl daemon-reload не удался"
systemctl enable agent-opencode.service >/dev/null 2>&1 || die "systemctl enable agent-opencode не удался"
if [[ "$UNIT_CHANGED" -eq 1 || "$OC_ENV_CHANGED" -eq 1 ]]; then
  systemctl restart agent-opencode.service || die "systemctl restart agent-opencode не удался"
elif ! systemctl is-active --quiet agent-opencode.service; then
  systemctl start agent-opencode.service || die "systemctl start agent-opencode не удался"
fi
say "служба agent-opencode: $(systemctl is-active agent-opencode.service 2>/dev/null || true)"

# --- 7. worker.env: обновляем только переменные CODE_* (без вывода значений) ---
install -d -o "$WORKER_USER" -g "$WORKER_GROUP" -m 0750 "$(dirname "$WORKER_ENV_FILE")"
NEW_ENV="$(mktemp)"
MANAGED_KEYS="CODE_OPENCODE_URL CODE_OPENCODE_SERVER_PASSWORD CODE_OPENCODE_MODEL CODE_TASK_TIMEOUT CODE_WORK_ROOT CODE_WORKSPACE_HELPER CODE_WORKSPACE_USER CODE_REPO_URL CODE_REPO_PUSH_URL CODE_DEPLOY_KEY_FILE CODE_KNOWN_HOSTS_FILE CODE_STATE_DIR"
if [[ -f "$WORKER_ENV_FILE" ]]; then
  while IFS= read -r line || [[ -n "$line" ]]; do
    key="${line%%=*}"
    skip=0
    for k in $MANAGED_KEYS; do
      if [[ "$key" == "$k" ]]; then skip=1; break; fi
    done
    [[ "$skip" -eq 0 ]] && printf '%s\n' "$line"
  done < "$WORKER_ENV_FILE" > "$NEW_ENV"
else
  : > "$NEW_ENV"
fi
TASK_TIMEOUT_VALUE="$(effective_task_timeout "$WORKER_ENV_FILE")"
cat >> "$NEW_ENV" <<EOF
CODE_OPENCODE_URL=http://127.0.0.1:$OPENCODE_PORT
CODE_OPENCODE_SERVER_PASSWORD=$OC_PASSWORD
CODE_OPENCODE_MODEL=$CODE_MODEL
CODE_TASK_TIMEOUT=$TASK_TIMEOUT_VALUE
CODE_WORK_ROOT=$WORK_ROOT
CODE_WORKSPACE_HELPER=/usr/local/lib/hub-agent/workspace
CODE_WORKSPACE_USER=$AGENT_USER
CODE_REPO_URL=$REPO_URL
CODE_REPO_PUSH_URL=$PUSH_URL
CODE_DEPLOY_KEY_FILE=$DEPLOY_KEY
CODE_KNOWN_HOSTS_FILE=$KNOWN_HOSTS
CODE_STATE_DIR=$CODE_STATE_DIR
EOF
chmod 0600 "$NEW_ENV"
ENV_CHANGED=0
if [[ ! -f "$WORKER_ENV_FILE" ]] || ! cmp -s "$NEW_ENV" "$WORKER_ENV_FILE"; then
  install -o "$WORKER_USER" -g "$WORKER_GROUP" -m 0600 "$NEW_ENV" "$WORKER_ENV_FILE"
  ENV_CHANGED=1
fi
rm -f "$NEW_ENV"
if [[ "$ENV_CHANGED" -eq 1 ]]; then
  say "worker.env обновлён ($WORKER_ENV_FILE): переменные CODE_* (значения секретов не выводились)"
  systemctl restart hub-worker.service || die "worker.env обновлён, но systemctl restart hub-worker не удался — перезапустите службу вручную"
  say "служба hub-worker перезапущена (новые CODE_* подхвачены)"
else
  say "worker.env без изменений ($WORKER_ENV_FILE); перезапуск hub-worker не требуется"
fi

# --- 8. Публичный ключ и напоминания (без секретов) ---
echo
echo "=== Публичный deploy key (добавить в GitHub → Settings → Deploy keys, Allow write access) ==="
cat "$DEPLOY_KEY.pub"
echo "=============================================================================================="
cat <<EOF

Напоминания:
1. GitHub → репозиторий → Settings → Deploy keys → Add deploy key: вставьте ключ выше и
   включите "Allow write access". Приватный ключ остаётся только у воркера:
   $DEPLOY_KEY (владелец $WORKER_USER, 0600); пользователю $AGENT_USER он недоступен.
2. GitHub → Settings → Branches / Rulesets для master: запретить force push и удаление
   master. Обычный push в master разрешён (решение координатора, add1); слияние
   agent/<taskid> в master делает воркер на следующем этапе, не этот скрипт.
3. Ключи хаба, GitHub и Token Harbor пользователю $AGENT_USER не выдавать.
4. В $AGENT_HOME/.config/opencode не должно быть MCP-серверов: воркер не примет
   код-задачу, если GET /mcp показывает хоть один не-disabled сервер.
5. Переменные CODE_* записаны в $WORKER_ENV_FILE (остальные строки не тронуты,
   секреты не печатались; существующий CODE_TASK_TIMEOUT сохранён). Если файл
   менялся, служба hub-worker перезапущена этим скриптом.
EOF
