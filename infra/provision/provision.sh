#!/usr/bin/env bash
#
# Идемпотентная подготовка VDS. Скрипт выполняется на сервере по SSH из
# рабочего процесса `provision-vds` (`.sourcecraft/ci.yaml`): CI передаёт его
# на сервер через stdin, поэтому в репозитории он нужен как единственный
# источник модулей подготовки.
#
# Контракт:
#   * повторный запуск без изменений на сервере завершается успешно и не
#     выполняет разрушающих действий — каждый модуль сверяется с текущим
#     состоянием перед изменением;
#   * одновременные прогоны на одном сервере сериализуются через каталог
#     блокировки, поэтому две подготовки не могут идти параллельно;
#   * при `--dry-run true` модули только сообщают, что было бы сделано.
#
# Использование:
#   provision.sh --step <all|docker|registry|deploydir|testdata|nginx|tls|logs> \
#                [--profile medical|reader] \
#                [--dry-run true|false] [--deploy-path <путь>] \
#                [--domain <домен>] [--image-tag <тег>] [--lock-timeout <сек>]
#
# Профиль выбирает продукт до вычисления каталогов и имён vhost. `medical` —
# существующая установка Medical Parser (`/opt/confidentscan`, порт 8080);
# `reader` — второй независимый stack OCR Reader (`/opt/ocr-reader`, порт
# 8081), который не должен пересекаться с медицинским ни каталогом, ни
# портом, ни именем сайта, ни доменом.
set -euo pipefail

STEP="all"
DRY_RUN="false"
# Профиль и зависящие от него значения (каталог деплоя, имя сайта, upstream)
# заполняются в `select_profile` после разбора аргументов, поэтому профиль
# выбирается раньше вычисления путей и имён конфигов.
PROFILE="${PROFILE:-medical}"
DEPLOY_PATH="${DEPLOY_PATH:-}"
DEPLOY_USER="${DEPLOY_USER:-}"
DOMAIN="${DOMAIN:-}"
IMAGE_TAG="${IMAGE_TAG:-}"
IMAGE_NAME="${IMAGE_NAME:-}"
# Доступ к реестру настраивается по короткоживущему IAM-токену сервисного
# аккаунта, привязанного к ВМ, из сервиса метаданных: долгоживущие ключи на
# сервере не хранятся.
REGISTRY_METADATA_URL="${REGISTRY_METADATA_URL:-http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token}"
LOCK_TIMEOUT="${PROVISION_LOCK_TIMEOUT:-600}"
LOCK_DIR="${PROVISION_LOCK_DIR:-/tmp/confidentscan-provision-vds.lock}"
RETRY_ATTEMPTS="${RETRY_ATTEMPTS:-3}"
RETRY_DELAY="${RETRY_DELAY:-5}"
# Источники файлов каталога деплоя: `compose.yaml` (INFRA-03) и образец
# `.env` передаются на сервер отдельно и читаются модулем deploydir, поэтому
# они не дублируются в этом скрипте. `FORCE_OVERWRITE` разрешает перезапись
# существующих `.env`/`known_hosts` — по умолчанию они сохраняются.
COMPOSE_SOURCE="${COMPOSE_SOURCE:-}"
ENV_EXAMPLE="${ENV_EXAMPLE:-}"
FORCE_OVERWRITE="${FORCE_OVERWRITE:-false}"
# Явное согласие на замену ранее созданного конфликтующего vhost того же
# домена. По умолчанию конфликт домена остаётся запретом до записи;
# `REPLACE_NGINX_VHOST` не связан с `FORCE_OVERWRITE` и не разрешает
# перезапись `.env`/`known_hosts`.
REPLACE_NGINX_VHOST="${REPLACE_NGINX_VHOST:-false}"

# Минимальная мажорная версия Docker Engine и набор пакетов из официального
# репозитория. Версии зафиксированы в runbook (README.md, «Подготовка VDS»);
# фактически установленные версии сохраняются в артефакт
# provision-report/docker.txt.
DOCKER_MIN_MAJOR="${DOCKER_MIN_MAJOR:-24}"
DOCKER_PACKAGES=(
  docker-ce
  docker-ce-cli
  containerd.io
  docker-buildx-plugin
  docker-compose-plugin
)
DOCKER_KEYRING="/etc/apt/keyrings/docker.gpg"
DOCKER_APT_SOURCE="/etc/apt/sources.list.d/docker.list"
DOCKER_APT_REPO="https://download.docker.com/linux"

# Ротация логов Docker и мониторинг диска (шаг logs). Значения ротации
# согласованы с блоком `logging` сервиса `web` в compose.yaml (INFRA-03):
# драйвер json-file, max-size 10m, max-file 3. Эталонный конфиг —
# docs/infra/daemon.json.example. Порог заполнения диска задаётся в процентах.
DOCKER_DAEMON_JSON="${DOCKER_DAEMON_JSON:-/etc/docker/daemon.json}"
LOG_MAX_SIZE="${LOG_MAX_SIZE:-10m}"
LOG_MAX_FILE="${LOG_MAX_FILE:-3}"
DISK_USAGE_THRESHOLD="${DISK_USAGE_THRESHOLD:-85}"
DISK_PATH="${DISK_PATH:-/}"
DISK_CHECK_SCRIPT="${DISK_CHECK_SCRIPT:-/usr/local/bin/confidentscan-disk-check.sh}"
DISK_CHECK_SERVICE="confidentscan-disk-check.service"
DISK_CHECK_TIMER="confidentscan-disk-check.timer"
SYSTEMD_UNIT_DIR="${SYSTEMD_UNIT_DIR:-/etc/systemd/system}"
LOGROTATE_CONF="${LOGROTATE_CONF:-/etc/logrotate.d/confidentscan}"

# Параметры системного reverse proxy (шаг nginx). Каталог sites-available —
# стандартное место для server-блоков в пакете nginx из Debian/Ubuntu;
# sites-enabled/default из дистрибутива конфликтует на :80 и отключается.
# Имя сайта и upstream зависят от профиля и заполняются в `select_profile`.
NGINX_SITES_DIR="${NGINX_SITES_DIR:-/etc/nginx/sites-available}"
NGINX_SITES_ENABLED_DIR="${NGINX_SITES_ENABLED_DIR:-/etc/nginx/sites-enabled}"
NGINX_SITE_NAME="${NGINX_SITE_NAME:-}"
NGINX_SITE_AVAILABLE="${NGINX_SITE_AVAILABLE:-}"
NGINX_SITE_ENABLED="${NGINX_SITE_ENABLED:-}"
NGINX_UPSTREAM="${NGINX_UPSTREAM:-}"
# Каталог резервных копий заменяемых vhost. Лежит вне каталогов, которые
# включает Nginx, поэтому копии не становятся активными vhost и не находятся
# повторной проверкой конфликта.
NGINX_BACKUP_DIR="${NGINX_BACKUP_DIR:-/var/backups/confidentscan-provision}"

# Константы существующей установки Medical Parser. Reader — независимый
# продукт, поэтому его каталог, порт upstream, имя сайта и домен не должны
# совпадать с медицинскими: иначе provisioning перезапишет чужой vhost или
# займёт уже используемый loopback-порт. Эти значения используются только для
# проверки изоляции, а не для доступа к чужой установке.
MEDICAL_DEPLOY_PATH="${MEDICAL_DEPLOY_PATH:-/opt/confidentscan}"
MEDICAL_SITE_NAME="${MEDICAL_SITE_NAME:-confidentscan}"
MEDICAL_UPSTREAM_PORT="${MEDICAL_UPSTREAM_PORT:-8080}"

# Параметры TLS (шаг tls). Сертификат Let's Encrypt выпускается через ACME
# HTTP-01 с webroot: certbot кладёт файл проверки в каталог, который раздаёт
# системный Nginx. Имя сертификата и каталог live выводятся из домена, поэтому
# повторный прогон обновляет тот же сертификат. `TLS_PUBLIC_IP` нужен на
# площадках с NAT (публичный адрес не виден на интерфейсе): он используется в
# DNS-предпроверке. `RENDER_HSTS=auto` сохраняет текущее состояние конфига по
# HSTS; шаг tls управляет заголовком явно, чтобы HSTS не попал в конфиг раньше
# успешной проверки HTTPS.
LETSENCRYPT_LIVE_DIR="${LETSENCRYPT_LIVE_DIR:-/etc/letsencrypt/live}"
TLS_WEBROOT="${TLS_WEBROOT:-/var/www/certbot}"
TLS_EMAIL="${TLS_EMAIL:-}"
TLS_PUBLIC_IP="${TLS_PUBLIC_IP:-}"
TLS_HSTS_MAX_AGE="${TLS_HSTS_MAX_AGE:-31536000}"
CERTBOT_RENEW_HOOK="${CERTBOT_RENEW_HOOK:-/etc/letsencrypt/renewal-hooks/deploy/confidentscan-reload-nginx.sh}"
CERTBOT_TIMER="${CERTBOT_TIMER:-certbot.timer}"
RENDER_HSTS="${RENDER_HSTS:-auto}"

# Параметры шага testdata: каталог тестовых данных и результатов
# регрессионного тестирования OCR. Данные содержат медицинские сведения,
# поэтому каталоги размещаются вне web root, `dist`, каталога Nginx и каталога
# деплоя, а права ограничиваются владельцем (0700). По умолчанию — вне
# репозитория, в /opt/medical-ocr.
TEST_DATA_ROOT="${TEST_DATA_ROOT:-/opt/medical-ocr}"
TEST_DATA_DIR="${TEST_DATA_DIR:-$TEST_DATA_ROOT/test-data/ocr-regression}"
TEST_RESULTS_DIR="${TEST_RESULTS_DIR:-$TEST_DATA_ROOT/test-results/ocr-regression}"
TEST_DATA_MODE="${TEST_DATA_MODE:-700}"

log() { printf '%s\n' "$*"; }

usage() {
  cat <<'EOF'
provision.sh — идемпотентная подготовка VDS.

Параметры:
  --step <name>        Шаг подготовки: all, docker, registry, deploydir,
                       testdata, nginx, tls, logs. По умолчанию all.
  --profile <name>     Профиль продукта: medical (по умолчанию) или reader.
                       Reader разрешает только deploydir, registry, nginx, tls
                       и использует свои каталог/порт/имя сайта.
  --dry-run <bool>     Пробный прогон без изменений (true|false).
  --deploy-path <dir>  Каталог деплоя приложения.
  --deploy-user <name> Пользователь деплоя (получает доступ к Docker).
  --domain <domain>    Домен приложения.
  --image-name <name>  Полное имя образа без тега (для шага registry).
  --image-tag <tag>    Тег образа для доступа к реестру.
  --compose-source <f> Источник compose.yaml для каталога деплоя.
  --env-example <file> Образец .env для каталога деплоя.
  --test-data-dir <d>  Каталог тестовых данных OCR-регрессии (шаг testdata).
  --test-results-dir <d>
                       Каталог результатов OCR-регрессии (шаг testdata).
  --force <bool>       Перезаписать существующие .env/known_hosts (true|false).
  --replace-nginx-vhost <bool>
                       Заменить ранее созданный сгенерированный vhost того же
                       домена (true|false, по умолчанию false).
  --lock-timeout <s>   Ожидание блокировки, секунд.
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --step) STEP="$2"; shift 2 ;;
    --profile) PROFILE="$2"; shift 2 ;;
    --dry-run) DRY_RUN="$2"; shift 2 ;;
    --deploy-path) DEPLOY_PATH="$2"; shift 2 ;;
    --deploy-user) DEPLOY_USER="$2"; shift 2 ;;
    --domain) DOMAIN="$2"; shift 2 ;;
    --image-name) IMAGE_NAME="$2"; shift 2 ;;
    --image-tag) IMAGE_TAG="$2"; shift 2 ;;
    --compose-source) COMPOSE_SOURCE="$2"; shift 2 ;;
    --env-example) ENV_EXAMPLE="$2"; shift 2 ;;
    --test-data-dir) TEST_DATA_DIR="$2"; shift 2 ;;
    --test-results-dir) TEST_RESULTS_DIR="$2"; shift 2 ;;
    --force) FORCE_OVERWRITE="$2"; shift 2 ;;
    --replace-nginx-vhost) REPLACE_NGINX_VHOST="$2"; shift 2 ;;
    --lock-timeout) LOCK_TIMEOUT="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) log "provision: неизвестный параметр: $1" >&2; usage >&2; exit 2 ;;
  esac
done

case "$REPLACE_NGINX_VHOST" in
  true|false) ;;
  *)
    log "provision: неверное значение --replace-nginx-vhost: '$REPLACE_NGINX_VHOST' (ожидается true или false)" >&2
    exit 2
    ;;
esac

is_dry_run() { [ "$DRY_RUN" = "true" ]; }

# --- Профиль продукта ---

# Заполняет зависящие от профиля значения (каталог деплоя, имя сайта,
# upstream) и вычисляет пути vhost. Явно заданные значения (аргументы или
# переменные окружения) имеют приоритет и не переопределяются профилем.
select_profile() {
  case "$PROFILE" in
    medical)
      DEPLOY_PATH="${DEPLOY_PATH:-/opt/confidentscan}"
      NGINX_SITE_NAME="${NGINX_SITE_NAME:-confidentscan}"
      NGINX_UPSTREAM="${NGINX_UPSTREAM:-http://127.0.0.1:8080}"
      ;;
    reader)
      DEPLOY_PATH="${DEPLOY_PATH:-/opt/ocr-reader}"
      NGINX_SITE_NAME="${NGINX_SITE_NAME:-ocr-reader}"
      NGINX_UPSTREAM="${NGINX_UPSTREAM:-http://127.0.0.1:8081}"
      ;;
    *)
      log "provision: неизвестный профиль: '$PROFILE' (ожидается medical или reader)" >&2
      exit 2
      ;;
  esac
  NGINX_SITE_AVAILABLE="${NGINX_SITE_AVAILABLE:-$NGINX_SITES_DIR/$NGINX_SITE_NAME.conf}"
  NGINX_SITE_ENABLED="${NGINX_SITE_ENABLED:-$NGINX_SITES_ENABLED_DIR/$NGINX_SITE_NAME.conf}"
}

# Шаги профиля. Reader — только app-specific этапы: общий Docker, certbot и
# Nginx уже установлены профилем Medical Parser, а `testdata` и ротация логов
# относятся к медицинским данным и на Reader не выполняются.
profile_steps() {
  case "$PROFILE" in
    reader) printf '%s\n' deploydir registry nginx tls ;;
    *) printf '%s\n' docker registry deploydir testdata nginx tls logs ;;
  esac
}

# Разрешён ли шаг выбранным профилем. Явный запуск запрещённого шага (например,
# `--profile reader --step testdata`) завершается безопасным отказом.
step_allowed() {
  local step="$1" allowed
  for allowed in $(profile_steps); do
    [ "$allowed" = "$step" ] && return 0
  done
  return 1
}

# Порт из адреса upstream (`http://127.0.0.1:8081` → `8081`).
upstream_port() {
  printf '%s' "${1##*:}" | tr -d '/'
}

# Отказ до записи при пересечении с существующей установкой Medical Parser:
# каталог деплоя, порт upstream, имя сайта и домен Reader не должны совпадать
# с медицинскими, иначе provisioning перезапишет чужой vhost или займёт
# используемый loopback-порт. Проверка только читает состояние, поэтому
# безопасна и в dry-run.
validate_profile_isolation() {
  [ "$PROFILE" = "reader" ] || return 0

  local port
  port="$(upstream_port "$NGINX_UPSTREAM")"
  if [ "$(canonicalize_path "$DEPLOY_PATH")" = "$(canonicalize_path "$MEDICAL_DEPLOY_PATH")" ]; then
    log "provision: каталог деплоя Reader совпадает с Medical Parser ($MEDICAL_DEPLOY_PATH) — отказ до записи" >&2
    return 1
  fi
  if [ "$NGINX_SITE_NAME" = "$MEDICAL_SITE_NAME" ]; then
    log "provision: имя сайта Reader совпадает с Medical Parser ($MEDICAL_SITE_NAME) — отказ до записи" >&2
    return 1
  fi
  if [ "$port" = "$MEDICAL_UPSTREAM_PORT" ]; then
    log "provision: порт upstream Reader совпадает с Medical Parser ($MEDICAL_UPSTREAM_PORT) — отказ до записи" >&2
    return 1
  fi
  validate_domain_not_used || return 1
}

# Печатает конфиги каталога sites-available (кроме собственного vhost профиля),
# обслуживающие запрошенный домен в директиве server_name.
list_conflicting_vhosts() {
  local file line token
  for file in "$NGINX_SITES_DIR"/*.conf; do
    [ -f "$file" ] || continue
    [ "$file" = "$NGINX_SITE_AVAILABLE" ] && continue
    while IFS= read -r line; do
      case "$line" in
        *server_name*) ;;
        *) continue ;;
      esac
      line="${line%%#*}"
      for token in $line; do
        token="${token%;}"
        if [ "$token" = "$DOMAIN" ]; then
          printf '%s\n' "$file"
          break 2
        fi
      done
    done <"$file"
  done
}

# Признак того, что файл — сгенерированный provisioning-скриптом vhost,
# обслуживающий исключительно запрошенный домен. Решение принимается по
# содержимому (маркер генерации и полный список server_name), а не по имени
# файла: отсутствие маркера или любой другой домен делают конфиг неоднозначным.
conflict_vhost_is_replaceable() {
  local file="$1" line token served=0
  grep -qF 'Сгенерировано infra/provision/provision.sh' "$file" || return 1
  while IFS= read -r line; do
    case "$line" in
      *server_name*) ;;
      *) continue ;;
    esac
    line="${line%%#*}"
    for token in $line; do
      token="${token%;}"
      [ "$token" = "server_name" ] && continue
      [ -z "$token" ] && continue
      [ "$token" = "$DOMAIN" ] || return 1
      served=1
    done
  done <"$file"
  [ "$served" = 1 ]
}

# Обслуживает ли файл указанный домен в директиве server_name.
file_serves_domain() {
  local file="$1" domain="$2" line token
  while IFS= read -r line; do
    case "$line" in
      *server_name*) ;;
      *) continue ;;
    esac
    line="${line%%#*}"
    for token in $line; do
      token="${token%;}"
      [ "$token" = "$domain" ] && return 0
    done
  done <"$file"
  return 1
}

# Проверяет, что среди ссылок sites-enabled нет другого активного vhost для
# того же домена, который не сводится к заменяемому файлу: иначе после замены
# для домена остались бы два server-блока.
enabled_links_are_related() {
  local conflict="$1" entry resolved
  for entry in "$NGINX_SITES_ENABLED_DIR"/*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    resolved="$(readlink -f "$entry" 2>/dev/null || printf '%s' "$entry")"
    [ "$resolved" = "$(readlink -f "$conflict")" ] && continue
    [ "$resolved" = "$(readlink -f "$NGINX_SITE_AVAILABLE")" ] && continue
    [ -f "$resolved" ] || continue
    if file_serves_domain "$resolved" "$DOMAIN"; then
      log "provision: активная ссылка $entry указывает на другой vhost домена $DOMAIN ($resolved) — отказ" >&2
      return 1
    fi
  done
  return 0
}

# Определяет единственный заменяемый конфликтующий vhost домена. Возвращает 1,
# если конфликта нет, 0 при успехе (заполняет CONFLICT_VHOST_FILE и
# CONFLICT_ENABLED_LINKS) и ненулевой код с сообщением, если конфликт
# неоднозначен или небезопасен для замены.
CONFLICT_VHOST_FILE=""
CONFLICT_ENABLED_LINKS=()

resolve_conflict() {
  CONFLICT_VHOST_FILE=""
  CONFLICT_ENABLED_LINKS=()
  local conflicts count file link
  conflicts="$(list_conflicting_vhosts)"
  [ -n "$conflicts" ] || return 1
  count="$(printf '%s\n' "$conflicts" | grep -c .)"
  if [ "$count" -ne 1 ]; then
    log "provision: домен $DOMAIN обслуживается несколькими vhost — замена неоднозначна, отказ" >&2
    return 2
  fi
  file="$conflicts"
  if ! conflict_vhost_is_replaceable "$file"; then
    log "provision: конфликтующий vhost $file не является однозначно сгенерированным provisioning-скриптом vhost для домена $DOMAIN — отказ" >&2
    return 2
  fi
  enabled_links_are_related "$file" || return 2
  CONFLICT_VHOST_FILE="$file"
  for link in "$NGINX_SITES_ENABLED_DIR"/*; do
    [ -L "$link" ] || continue
    if [ "$(readlink -f "$link" 2>/dev/null)" = "$(readlink -f "$file")" ]; then
      CONFLICT_ENABLED_LINKS+=("$link")
    fi
  done
  return 0
}

# Домен Reader не должен уже обслуживаться другим vhost (например, Medical
# Parser): иначе новый server-блок перехватит чужой трафик. Просматриваются
# конфиги каталога sites-available, кроме собственного vhost Reader. При
# `REPLACE_NGINX_VHOST=true` конфликт разрешено заменить только на шаге nginx
# (или внутри `all`), причём лишь когда он однозначно идентифицирован.
validate_domain_not_used() {
  [ -n "$DOMAIN" ] || return 0
  local conflicts
  conflicts="$(list_conflicting_vhosts)"
  [ -n "$conflicts" ] || return 0

  if [ "$REPLACE_NGINX_VHOST" != "true" ]; then
    log "provision: домен $DOMAIN уже используется в $(printf '%s' "$conflicts" | head -n1) — отказ до записи; для замены сгенерированного vhost задайте REPLACE_NGINX_VHOST=true" >&2
    return 1
  fi

  case "$STEP" in
    nginx|all) ;;
    *)
      log "provision: домен $DOMAIN конфликтует с существующим vhost — выполните шаг nginx с REPLACE_NGINX_VHOST=true" >&2
      return 1
      ;;
  esac

  resolve_conflict || return 1
  return 0
}

# Повторяет команду при временных ошибках (сеть, реестр, менеджер пакетов).
retry() {
  local attempt=1
  until "$@"; do
    if [ "$attempt" -ge "$RETRY_ATTEMPTS" ]; then
      log "provision: команда не выполнена после ${attempt} попыток: $*" >&2
      return 1
    fi
    log "provision: повтор ${attempt}/${RETRY_ATTEMPTS}: $*" >&2
    attempt=$((attempt + 1))
    sleep "$RETRY_DELAY"
  done
}

# Обёртка над `apt-get` с повторами и неинтерактивным режимом: пакетные
# операции не должны ждать ввода и обязаны переживать временные сбои сети.
apt_retry() {
  retry env DEBIAN_FRONTEND=noninteractive apt-get "$@"
}

# Блокировка исключает одновременный прогон на одном сервере: пока держится
# каталог блокировки, второй прогон ждёт его освобождения.
acquire_lock() {
  local waited=0
  while ! mkdir "$LOCK_DIR" 2>/dev/null; do
    if [ "$waited" -ge "$LOCK_TIMEOUT" ]; then
      log "provision: другой прогон удерживает блокировку $LOCK_DIR" >&2
      exit 3
    fi
    log "provision: ожидание блокировки $LOCK_DIR (${waited}s)" >&2
    sleep 5
    waited=$((waited + 5))
  done
  trap 'rmdir "$LOCK_DIR" 2>/dev/null || true' EXIT
}

# --- Модули подготовки. Каждый модуль идемпотентен и наполняется отдельно. ---

# --- Шаг docker: Docker Engine и Compose plugin из официального репозитория. ---

require_root() {
  if [ "$(id -u)" -ne 0 ]; then
    log "provision: для изменяющих действий нужны права root" >&2
    return 1
  fi
}

# Версия Docker Engine (демона), например `27.3.1`. Если демон недоступен,
# возвращается версия CLI: оба пакета ставятся из официального репозитория и
# обычно совпадают, а проверка готовности не должна блокироваться из-за
# остановленного сервиса.
docker_engine_version() {
  local version
  version="$(docker version --format '{{.Server.Version}}' 2>/dev/null || true)"
  if [ -n "$version" ]; then
    printf '%s\n' "$version"
    return 0
  fi
  docker --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -n1
}

# Мажорная версия установленного Docker Engine, например `27`. Пусто, если
# docker не установлен.
docker_engine_major() {
  docker_engine_version | grep -oE '^[0-9]+'
}

# Готовность проверяется по трём признакам: бинарь на месте, доступен Compose
# plugin v2 (`docker compose version`) и версия Engine не ниже зафиксированной
# в runbook. Только тогда шаг считается выполненным и пропускается.
docker_ready() {
  command -v docker >/dev/null 2>&1 || return 1
  docker compose version >/dev/null 2>&1 || return 1
  local major
  major="$(docker_engine_major)"
  [ -n "$major" ] && [ "$major" -ge "$DOCKER_MIN_MAJOR" ]
}

# Удаляет только реально установленные конфликтующие пакеты: старые
# docker.io/docker-compose и родственные containerd/runc из репозитория
# дистрибутива мешают пакетам docker-ce из официального репозитория.
remove_conflicting_docker() {
  local pkg
  local present=()
  for pkg in docker.io docker-compose docker-compose-v2 podman-docker containerd runc; do
    if dpkg-query -W -f='${Status}' "$pkg" 2>/dev/null | grep -q "install ok installed"; then
      present+=("$pkg")
    fi
  done
  if [ "${#present[@]}" -eq 0 ]; then
    log "конфликтующие distro-пакеты не найдены"
    return 0
  fi
  log "удаление конфликтующих пакетов: ${present[*]}"
  apt_retry remove -y "${present[@]}"
}

# Подключает официальный репозиторий Docker. Идемпотентно: если ключ и
# источник уже на месте, повторная загрузка не выполняется.
install_docker_repository() {
  if [ -f "$DOCKER_KEYRING" ] && [ -f "$DOCKER_APT_SOURCE" ]; then
    log "официальный репозиторий Docker уже подключён"
    return 0
  fi

  local id codename arch
  id="$(. /etc/os-release && printf '%s' "$ID")"
  codename="$(. /etc/os-release && printf '%s' "${VERSION_CODENAME:-}")"
  arch="$(dpkg --print-architecture)"

  apt_retry install -y ca-certificates curl gnupg
  retry install -m 0755 -d /etc/apt/keyrings
  retry curl -fsSL "${DOCKER_APT_REPO}/${id}/gpg" -o "$DOCKER_KEYRING"
  chmod a+r "$DOCKER_KEYRING"

  # Кодовое имя релиза обязательно для официального репозитория; если оно не
  # объявлено, шаг останавливается с понятной ошибкой вместо битого источника.
  if [ -z "$codename" ]; then
    log "provision: не удалось определить VERSION_CODENAME из /etc/os-release" >&2
    return 1
  fi
  printf 'deb [arch=%s signed-by=%s] %s %s %s stable\n' \
    "$arch" "$DOCKER_KEYRING" "$DOCKER_APT_REPO" "$id" "$codename" > "$DOCKER_APT_SOURCE"
}

install_docker_packages() {
  # Индекс обновляется всегда: репозиторий мог быть подключён прошлым прогоном,
  # но индекс устареть, и тогда установка docker-ce не найдёт пакет.
  apt_retry update
  apt_retry install -y "${DOCKER_PACKAGES[@]}"
}

# Включает автозапуск сервиса и поднимает его. Повторный вызов — no-op.
ensure_docker_service() {
  if systemctl is-enabled docker >/dev/null 2>&1 && systemctl is-active docker >/dev/null 2>&1; then
    log "сервис docker уже enabled и active"
    return 0
  fi
  retry systemctl enable --now docker
}

# Даёт деплой-пользователю доступ к Docker без sudo. Пользователь берётся из
# --deploy-user, иначе из SUDO_USER/текущего пользователя. Если пользователь
# не задан или это root, доступ уже есть.
ensure_docker_access() {
  local user="${DEPLOY_USER:-${SUDO_USER:-$(id -un)}}"
  if [ -z "$user" ] || [ "$user" = "root" ]; then
    log "деплой-пользователь не задан — доступ к Docker через root"
    return 0
  fi
  if ! id -u "$user" >/dev/null 2>&1; then
    log "деплой-пользователь $user не найден — пропуск" >&2
    return 0
  fi
  if id -nG "$user" | tr ' ' '\n' | grep -qx docker; then
    log "деплой-пользователь $user уже в группе docker"
    return 0
  fi
  retry usermod -aG docker "$user"
  log "деплой-пользователь $user добавлен в группу docker (нужен новый вход)"
}

module_docker() {
  log "== шаг: docker =="

  if docker_ready; then
    log "Docker Engine и Compose plugin уже установлены: $(docker --version 2>/dev/null)"
    if is_dry_run; then
      log "[dry-run] проверка автозапуска и доступа деплой-пользователя пропущена"
      return 0
    fi
    require_root || return 1
    ensure_docker_service
    ensure_docker_access
    return 0
  fi

  if is_dry_run; then
    log "[dry-run] Docker Engine и Compose plugin не установлены — будет подключён официальный репозиторий и установлены пакеты: ${DOCKER_PACKAGES[*]}"
    return 0
  fi

  require_root || return 1
  remove_conflicting_docker
  install_docker_repository
  install_docker_packages
  ensure_docker_service
  ensure_docker_access
}

# --- Шаг registry: доступ VDS к реестру образов под робот-аккаунтом (pull). ---

# Хост реестра выводится из IMAGE_NAME (`<host>/<path>`), поэтому смена
# реестра сводится к правке одной переменной.
registry_host() {
  printf '%s' "${IMAGE_NAME%%/*}"
}

# Тестовый образ для проверки доступа. Без явного тега используется `latest`.
registry_image_ref() {
  printf '%s:%s' "$IMAGE_NAME" "${IMAGE_TAG:-latest}"
}

# Пользователь, под которым выполняется pull: деплой-пользователь, а иначе
# текущий пользователь. Робот-аккаунт реестра имеет только право pull.
registry_user() {
  local user="${DEPLOY_USER:-${SUDO_USER:-$(id -un)}}"
  [ -n "$user" ] || user="$(id -un)"
  printf '%s' "$user"
}

# Домашний каталог пользователя реестра (для `~/.docker/config.json`).
registry_home() {
  local user="$1" home
  home="$(getent passwd "$user" 2>/dev/null | cut -d: -f6)"
  [ -n "$home" ] || home="${HOME:-/root}"
  printf '%s' "$home"
}

# Выполняет команду под пользователем реестра. Раннер поднимает весь скрипт
# через sudo (root), поэтому для записи в домашний каталог деплой-пользователя
# команда переключается на него через runuser; иначе выполняется напрямую.
# `runuser` без `-l` наследует окружение root, поэтому HOME и DOCKER_CONFIG
# задаются явно: иначе `docker login` писал бы в /root, а не в каталог
# деплой-пользователя, и настройка доступа к реестру не сработала бы.
as_registry_user() {
  local user="$1" home="$2"; shift 2
  if [ "$(id -u)" -eq 0 ] && [ -n "$user" ] && [ "$user" != "root" ] \
    && id -u "$user" >/dev/null 2>&1 && command -v runuser >/dev/null 2>&1; then
    runuser -u "$user" -- env HOME="$home" DOCKER_CONFIG="$home/.docker" "$@"
  else
    "$@"
  fi
}

# Гарантирует, что каталог `~/.docker` (700) и config.json (600) не доступны
# другим пользователям.
ensure_config_permissions() {
  local config="$1"
  [ -f "$config" ] || return 0
  chmod 600 "$config" 2>/dev/null || true
  chmod 700 "$(dirname "$config")" 2>/dev/null || true
}

# Короткоживущий IAM-токен сервисного аккаунта, привязанного к ВМ, из сервиса
# метаданных. Долгоживущие ключи реестра на сервере не хранятся.
fetch_metadata_iam_token() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsS --connect-timeout 2 --max-time 5 \
      -H 'Metadata-Flavor: Google' "$REGISTRY_METADATA_URL" 2>/dev/null
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O- --header='Metadata-Flavor: Google' --timeout=5 "$REGISTRY_METADATA_URL" 2>/dev/null
  fi \
    | grep -o '"access_token"[[:space:]]*:[[:space:]]*"[^"]*"' \
    | head -n1 | cut -d'"' -f4 || true
}

module_registry() {
  log "== шаг: registry =="

  if [ -z "$IMAGE_NAME" ]; then
    log "provision: для шага registry не задан IMAGE_NAME" >&2
    return 1
  fi
  # Полное имя образа обязано содержать хост и путь (`<host>/<path>`): без
  # этого хост и тестовый образ вывелись бы неверно, поэтому опечатка в
  # IMAGE_NAME отсекается сразу.
  case "$IMAGE_NAME" in
    */*) ;;
    *) log "provision: IMAGE_NAME должен быть в формате <host>/<path>: '$IMAGE_NAME'" >&2; return 1 ;;
  esac
  if [ -z "${IMAGE_NAME#*/}" ]; then
    log "provision: в IMAGE_NAME не задан путь образа после хоста: '$IMAGE_NAME'" >&2
    return 1
  fi

  local host target user home config
  host="$(registry_host)"
  # Хост без точки или порта и с пробелами/слэшами — почти наверняка ошибка в
  # IMAGE_NAME; вход в такой «реестр» бессмысленен.
  case "$host" in
    *[!A-Za-z0-9.:-]*|'') log "provision: неверный хост реестра из IMAGE_NAME: '$host'" >&2; return 1 ;;
    *.*|*:*) ;;
    *) log "provision: неверный хост реестра из IMAGE_NAME: '$host'" >&2; return 1 ;;
  esac
  target="$(registry_image_ref)"
  user="$(registry_user)"
  home="$(registry_home "$user")"
  config="$home/.docker/config.json"

  log "реестр: $host, образ: $target, пользователь: $user"

  # Пробный прогон ничего не выполняет: даже идемпотентная проверка `docker
  # pull` не запускается, чтобы не менять локальный кэш образов и не выдавать
  # «тестовый образ уже доступен» вместо сообщения dry-run.
  if is_dry_run; then
    log "[dry-run] docker login в $host и docker pull $target не выполняются"
    return 0
  fi

  # Идемпотентность: если тестовый образ уже скачивается, учётные данные
  # настроены и рабочи, поэтому шаг авторизации пропускается.
  if as_registry_user "$user" "$home" docker pull "$target" >/dev/null 2>&1; then
    log "тестовый образ уже доступен — авторизация не требуется"
    ensure_config_permissions "$config"
    return 0
  fi

  # Единственный способ входа — короткоживущий IAM-токен сервисного аккаунта,
  # привязанного к ВМ, из сервиса метаданных: долгоживущие ключи на сервере не
  # хранятся. Токен подаётся через stdin и не попадает в аргументы процесса и
  # логи; docker login сам создаёт ~/.docker и config.json с правами 600.
  local token
  # `|| true`: при недоступных метаданных функция возвращает ошибку, и без
  # этого `set -e` оборвал бы шаг до понятного сообщения ниже.
  token="$(fetch_metadata_iam_token || true)"
  if [ -z "$token" ]; then
    log "provision: не удалось получить IAM-токен сервисного аккаунта ВМ из метаданных" >&2
    return 1
  fi
  if ! printf '%s' "$token" | as_registry_user "$user" "$home" docker login "$host" \
    --username iam --password-stdin; then
    log "provision: не удалось выполнить docker login в $host" >&2
    return 1
  fi
  unset token
  ensure_config_permissions "$config"

  # Подтверждаем доступ: тестовый образ должен скачаться.
  if ! as_registry_user "$user" "$home" docker pull "$target" >/dev/null; then
    log "provision: docker pull $target не удался после авторизации" >&2
    return 1
  fi
  log "доступ к реестру подтверждён"
}

module_deploydir() {
  log "== шаг: deploydir =="

  local user group
  user="$(deploydir_user)"
  group="$(deploydir_group "$user")"

  if is_dry_run; then
    log "[dry-run] каталог деплоя $DEPLOY_PATH (750, владелец $user)"
    log "[dry-run] compose.yaml из ${COMPOSE_SOURCE:-<источник не задан>} (644)"
    log "[dry-run] .env из ${ENV_EXAMPLE:-<образец не задан>} (600, IMAGE_TAG=${IMAGE_TAG:-<пусто>})"
    # Reader не вводит собственный known_hosts и не меняет SSH-политику
    # Medical Parser, поэтому файл отпечатков создаётся только для медицинского
    # профиля.
    if [ "$PROFILE" != "reader" ]; then
      log "[dry-run] known_hosts для StrictHostKeyChecking=yes (600)"
    fi
    return 0
  fi

  # Смена владельца каталога и файлов на другого пользователя требует root.
  # Когда владельцем уже является текущий пользователь, шаг выполняется без
  # root — это делает модуль проверяемым в песочнице без прав root.
  if [ "$user" != "$(id -un)" ]; then
    require_root || return 1
  fi

  ensure_deploy_dir "$user" "$group"
  install_compose_file "$user" "$group"
  install_env_file "$user" "$group"
  if [ "$PROFILE" != "reader" ]; then
    ensure_known_hosts "$user" "$group"
  fi
}

# --- Вспомогательные функции шага deploydir. ---

# Пользователь-владелец каталога деплоя: деплой-пользователь (--deploy-user),
# иначе SUDO_USER или текущий пользователь. Несуществующий пользователь
# заменяется текущим, чтобы шаг не падал на неверном имени.
deploydir_user() {
  local user="${DEPLOY_USER:-${SUDO_USER:-$(id -un)}}"
  if [ -z "$user" ] || ! id -u "$user" >/dev/null 2>&1; then
    user="$(id -un)"
  fi
  printf '%s' "$user"
}

# Основная группа пользователя-владельца (для chown).
deploydir_group() {
  local user="$1" group
  group="$(id -gn "$user" 2>/dev/null || true)"
  [ -n "$group" ] || group="$(id -gn)"
  printf '%s' "$group"
}

# Назначает владельца, если это не текущий пользователь: смена владельца
# требует root, а для файлов, созданных текущим пользователем, chown не нужен.
set_deploydir_owner() {
  local user="$1" group="$2" path="$3"
  if [ "$user" = "$(id -un)" ]; then
    return 0
  fi
  chown "$user:$group" "$path"
}

# Идемпотентно создаёт каталог деплоя с правами 750 и владельцем-деплой-пользователем.
ensure_deploy_dir() {
  local user="$1" group="$2"
  if [ -d "$DEPLOY_PATH" ]; then
    log "каталог деплоя уже существует: $DEPLOY_PATH"
  elif ! mkdir -p "$DEPLOY_PATH" 2>/dev/null; then
    log "provision: не удалось создать $DEPLOY_PATH — нужны права на запись" >&2
    return 1
  fi
  chmod 750 "$DEPLOY_PATH"
  set_deploydir_owner "$user" "$group" "$DEPLOY_PATH"
}

# Размещает/обновляет compose.yaml из источника INFRA-03. Если файл уже
# совпадает с источником, он не перезаписывается (повторный прогон — no-op).
install_compose_file() {
  local user="$1" group="$2" target="$DEPLOY_PATH/compose.yaml"
  if [ -z "$COMPOSE_SOURCE" ] || [ ! -f "$COMPOSE_SOURCE" ]; then
    log "provision: не найден источник compose.yaml: '${COMPOSE_SOURCE:-<не задан>}'" >&2
    return 1
  fi
  if [ -f "$target" ] && cmp -s "$COMPOSE_SOURCE" "$target"; then
    log "compose.yaml уже актуален"
  else
    cp "$COMPOSE_SOURCE" "$target"
    log "compose.yaml размещён: $target"
  fi
  chmod 644 "$target"
  set_deploydir_owner "$user" "$group" "$target"
}

# Значение переменной из образца .env (берётся последнее присваивание).
env_example_value() {
  local key="$1"
  grep -E "^${key}=" "$ENV_EXAMPLE" 2>/dev/null | tail -n1 | cut -d= -f2- || true
}

# Размещает .env из образца, заполняя IMAGE_NAME и IMAGE_TAG. Существующий
# рабочий .env не перезаписывается без явного флага --force. Пустой IMAGE_TAG
# сохраняется намеренно: тогда `docker compose` завершается ошибкой, а не
# подставляет тег `latest`.
install_env_file() {
  local user="$1" group="$2" target="$DEPLOY_PATH/.env"
  if [ -f "$target" ] && [ "$FORCE_OVERWRITE" != "true" ]; then
    log ".env уже существует — обновление пропущено (для перезаписи нужен --force true)"
    chmod 600 "$target"
    set_deploydir_owner "$user" "$group" "$target"
    return 0
  fi
  if [ -z "$ENV_EXAMPLE" ] || [ ! -f "$ENV_EXAMPLE" ]; then
    log "provision: не найден образец .env: '${ENV_EXAMPLE:-<не задан>}'" >&2
    return 1
  fi
  local image_name="$IMAGE_NAME"
  [ -n "$image_name" ] || image_name="$(env_example_value IMAGE_NAME)"
  {
    sed -e "s|^IMAGE_NAME=.*|IMAGE_NAME=${image_name}|" \
        -e "s|^IMAGE_TAG=.*|IMAGE_TAG=${IMAGE_TAG}|" \
        "$ENV_EXAMPLE"
    grep -qE '^IMAGE_NAME=' "$ENV_EXAMPLE" || printf 'IMAGE_NAME=%s\n' "$image_name"
    grep -qE '^IMAGE_TAG=' "$ENV_EXAMPLE" || printf 'IMAGE_TAG=%s\n' "$IMAGE_TAG"
  } > "$target"
  chmod 600 "$target"
  set_deploydir_owner "$user" "$group" "$target"
  log ".env размещён: $target (IMAGE_NAME=${image_name:-<из образца>}, IMAGE_TAG=${IMAGE_TAG:-<пусто>})"
}

# Хосты, для которых собираются отпечатки сервера: localhost, имя хоста и его
# IP-адреса — чтобы known_hosts подошёл и при подключении по имени, и по IP.
known_hosts_hosts() {
  {
    hostname 2>/dev/null || true
    hostname -f 2>/dev/null || true
    hostname -I 2>/dev/null || true
    printf 'localhost\n'
  } | tr ' ' '\n' | sed '/^$/d' | sort -u
}

# Размещает known_hosts с отпечатками сервера для StrictHostKeyChecking=yes
# (INFRA-07). Существующий файл не перезаписывается без --force, поэтому
# рабочий known_hosts не теряется при повторном прогоне; для пересозданного
# сервера отпечатки обновляются прогоном с --force true.
ensure_known_hosts() {
  local user="$1" group="$2" target="$DEPLOY_PATH/known_hosts"
  if [ -f "$target" ] && [ "$FORCE_OVERWRITE" != "true" ]; then
    log "known_hosts уже существует — обновление пропущено (для перезаписи нужен --force true)"
    chmod 600 "$target"
    set_deploydir_owner "$user" "$group" "$target"
    return 0
  fi

  local hosts
  hosts="$(known_hosts_hosts)"
  if command -v ssh-keyscan >/dev/null 2>&1 && [ -n "$hosts" ]; then
    # shellcheck disable=SC2086
    ssh-keyscan -T 5 -t rsa,ecdsa,ed25519 $hosts > "$target" 2>/dev/null || true
  fi
  if [ ! -s "$target" ]; then
    # Запасной вариант без ssh-keyscan: публичные ключи хоста из /etc/ssh.
    : > "$target"
    local host key
    host="$(hostname 2>/dev/null || printf 'localhost')"
    for key in /etc/ssh/ssh_host_*_key.pub; do
      [ -f "$key" ] || continue
      printf '%s %s\n' "$host" "$(cat "$key")" >> "$target"
    done
  fi
  if [ ! -s "$target" ]; then
    log "provision: не удалось собрать known_hosts (нет ssh-keyscan и ключей хоста)" >&2
    return 1
  fi
  chmod 600 "$target"
  set_deploydir_owner "$user" "$group" "$target"
  log "known_hosts размещён: $target"
}

# --- Шаг testdata: безопасное размещение тестовых данных OCR-регрессии. ---

# Каталоги, доступные из интернета: web root системного Nginx, каталог его
# конфигурации и стандартный webroot ACME. Размещение медицинских данных под
# ними сделало бы их доступными по HTTP, поэтому такие пути запрещены.
TESTDATA_FORBIDDEN_PREFIXES=("/var/www" "/usr/share/nginx" "/etc/nginx")

# Проверяет права каталога тестовых данных: владелец должен иметь полный
# доступ, а группа и остальные — никакого. Допускаются только 700 и 750.
validate_testdata_mode() {
  case "$TEST_DATA_MODE" in
    700 | 750 | 0700 | 0750) ;;
    *)
      log "provision: недопустимые права каталога тестовых данных: '$TEST_DATA_MODE' (ожидается 700 или 750)" >&2
      return 1
      ;;
  esac
}

# Приводит путь к канонической форме: раскрывает симлинки существующих
# компонентов и лексически разворачивает `.`/`..`. Поэтому проверку размещения
# нельзя обойти путём вида `/opt/../var/www` или симлинком на web root.
# `realpath -m`/`readlink -m` не требуют существования пути; если ни одной из
# этих утилит нет, выполняется только лексическая нормализация.
canonicalize_path() {
  local path="$1"
  if command -v realpath >/dev/null 2>&1; then
    realpath -m -- "$path" 2>/dev/null && return 0
  fi
  if command -v readlink >/dev/null 2>&1; then
    readlink -m -- "$path" 2>/dev/null && return 0
  fi
  printf '%s\n' "$path"
}

# Проверяет, что путь абсолютный и не лежит внутри доступного из интернета
# каталога, `dist`/`public` или каталога деплоя. Сравнение ведётся по
# канонической форме пути, поэтому `..` и симлинки не обходят проверку.
# Возвращает 1 с понятным сообщением при нарушении.
validate_testdata_placement() {
  local path="$1" label="$2" forbidden resolved forbidden_resolved
  case "$path" in
    /*) ;;
    *)
      log "provision: $label должен быть абсолютным путём: '$path'" >&2
      return 1
      ;;
  esac
  resolved="$(canonicalize_path "$path")"
  for forbidden in "${TESTDATA_FORBIDDEN_PREFIXES[@]}" "$DEPLOY_PATH"; do
    [ -n "$forbidden" ] || continue
    forbidden_resolved="$(canonicalize_path "$forbidden")"
    case "$resolved" in
      "$forbidden_resolved" | "$forbidden_resolved"/*)
        log "provision: $label не должен находиться внутри доступного из интернета каталога '$forbidden': '$path'" >&2
        return 1
        ;;
    esac
  done
  case "$resolved" in
    */dist | */dist/* | */public | */public/*)
      log "provision: $label не должен находиться в web root/'dist'/'public': '$path'" >&2
      return 1
      ;;
  esac
}

# Идемпотентно создаёт каталог тестовых данных с ограниченными правами
# (по умолчанию 0700) и владельцем-деплой-пользователем. Новые промежуточные
# каталоги создаются с umask 077, поэтому вновь созданные родительские уровни
# тоже недоступны посторонним; уже существующие родительские каталоги шаг не
# меняет. Содержимое каталога не читается и не печатается.
ensure_testdata_dir() {
  local user="$1" group="$2" path="$3"
  if [ -d "$path" ]; then
    log "каталог уже существует: $path"
  elif ! (umask 077 && mkdir -p "$path") 2>/dev/null; then
    log "provision: не удалось создать $path — нужны права на запись" >&2
    return 1
  fi
  chmod "$TEST_DATA_MODE" "$path"
  set_deploydir_owner "$user" "$group" "$path"
}

module_testdata() {
  log "== шаг: testdata =="

  validate_testdata_mode || return 1
  validate_testdata_placement "$TEST_DATA_DIR" "каталог тестовых данных" || return 1
  validate_testdata_placement "$TEST_RESULTS_DIR" "каталог результатов" || return 1
  if [ "$(canonicalize_path "$TEST_DATA_DIR")" = "$(canonicalize_path "$TEST_RESULTS_DIR")" ]; then
    log "provision: каталог тестовых данных и каталог результатов должны различаться" >&2
    return 1
  fi

  local user group
  user="$(deploydir_user)"
  group="$(deploydir_group "$user")"

  if is_dry_run; then
    log "[dry-run] каталог тестовых данных $TEST_DATA_DIR получил бы права $TEST_DATA_MODE и владельца $user"
    log "[dry-run] каталог результатов $TEST_RESULTS_DIR получил бы права $TEST_DATA_MODE и владельца $user"
    return 0
  fi

  # Смена владельца каталогов на другого пользователя требует root. Когда
  # владельцем уже является текущий пользователь, шаг выполняется без root —
  # это делает модуль проверяемым в песочнице без прав root.
  if [ "$user" != "$(id -un)" ]; then
    require_root || return 1
  fi

  ensure_testdata_dir "$user" "$group" "$TEST_DATA_DIR"
  ensure_testdata_dir "$user" "$group" "$TEST_RESULTS_DIR"
  log "каталоги тестовых данных и результатов подготовлены (права $TEST_DATA_MODE, владелец $user)"
}

# --- Шаг nginx: системный reverse proxy на контейнер 127.0.0.1:8080. ---

# Признак установленного системного Nginx. Проверяется бинарь: пакет ставится
# один раз, повторный прогон шага установку пропускает.
nginx_installed() {
  command -v nginx >/dev/null 2>&1
}

install_nginx() {
  apt_retry update
  apt_retry install -y nginx
}

# Проверяет, что домен — это корректное DNS-имя. Значение подставляется в
# `server_name` и в shell-команду сбора результатов, поэтому пробелы, кавычки
# и прочие метасимволы недопустимы.
validate_domain() {
  local domain="$1"
  if [ -z "$domain" ] ||
    ! printf '%s' "$domain" |
      grep -Eq '^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$'; then
    log "provision: недопустимый домен: ${domain:-<пусто>}" >&2
    return 1
  fi
}

# Базовые security-заголовки и отключённый server_tokens. Используются и в
# HTTP-, и в HTTPS-server-блоке.
render_nginx_headers() {
  cat <<'EOF'
    server_tokens off;

    add_header X-Content-Type-Options "nosniff" always;
    add_header X-Frame-Options "SAMEORIGIN" always;
    add_header Referrer-Policy "strict-origin-when-cross-origin" always;
EOF
}

# location проверки ACME HTTP-01: certbot кладёт файл в webroot, который раздаёт
# Nginx. Префикс длиннее `/`, поэтому запросы проверки не уходят на upstream.
render_nginx_acme_location() {
  cat <<EOF
    location /.well-known/acme-challenge/ {
        root ${TLS_WEBROOT};
        default_type "text/plain";
    }
EOF
}

# Заголовок HSTS выставляется только после успешной проверки HTTPS. По
# умолчанию (`auto`) сохраняется текущее состояние конфига: шаг nginx не
# добавляет HSTS сам, а шаг tls управляет заголовком явно (`false` — до
# проверки, `true` — после), поэтому HSTS не может попасть в конфиг раньше
# проверки.
hsts_enabled() {
  case "$RENDER_HSTS" in
    true) return 0 ;;
    false) return 1 ;;
    *) hsts_present ;;
  esac
}

render_nginx_hsts() {
  hsts_enabled || return 0
  cat <<EOF
    add_header Strict-Transport-Security "max-age=${TLS_HSTS_MAX_AGE}" always;
EOF
}

# Проксирование на контейнер приложения. Экранирование \$host/\$remote_addr/\$...
# сохраняет переменные Nginx, а не подставляет их при рендеринге.
render_nginx_proxy_location() {
  cat <<EOF
    location / {
        proxy_pass ${NGINX_UPSTREAM};
        proxy_http_version 1.1;

        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_set_header X-Forwarded-Host \$host;
    }
EOF
}

# HTTP-server-блок до выпуска сертификата: только ACME-локация и проксирование.
render_nginx_http_site() {
  cat <<EOF
# Сгенерировано infra/provision/provision.sh (шаг nginx). Ручные правки
# перезаписываются; эталон — docs/infra/nginx-vds.conf.example.
server {
    listen 80;
    listen [::]:80;
    server_name ${DOMAIN};

$(render_nginx_headers)

$(render_nginx_acme_location)

$(render_nginx_proxy_location)
}
EOF
}

# HTTP→HTTPS редирект и TLS-server-блок. Добавляется только при действительном
# сертификате, иначе `nginx -t` не найдёт файлы сертификата.
render_nginx_tls_site() {
  local cert_dir="$1"
  cat <<EOF
# Сгенерировано infra/provision/provision.sh (шаги nginx и tls). Ручные правки
# перезаписываются; эталон — docs/infra/nginx-vds.conf.example.
server {
    listen 80;
    listen [::]:80;
    server_name ${DOMAIN};

$(render_nginx_acme_location)

    location / {
        return 301 https://\$host\$request_uri;
    }
}

server {
    listen 443 ssl;
    listen [::]:443 ssl;
    server_name ${DOMAIN};

    ssl_certificate     ${cert_dir}/fullchain.pem;
    ssl_certificate_key ${cert_dir}/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_prefer_server_ciphers off;
    ssl_session_cache shared:SSL:10m;
    ssl_session_timeout 1d;
    ssl_session_tickets off;

$(render_nginx_headers)

$(render_nginx_hsts)

$(render_nginx_proxy_location)
}
EOF
}

# Печатает server-блок: server_name из --domain, проксирование на
# $NGINX_UPSTREAM. При действительном сертификате рендерится HTTPS-конфиг с
# редиректом HTTP→HTTPS, иначе — HTTP-блок с ACME-локацией.
render_nginx_site() {
  if tls_certificate_valid; then
    render_nginx_tls_site "$(tls_certificate_dir)"
  else
    render_nginx_http_site
  fi
}

# Пишет server-блок только при изменении содержимого и включает сайт.
# Возвращает 0, если файл или симлинк были изменены, иначе 1 (no-op).
ensure_nginx_site() {
  local changed="false" tmp
  tmp="$(mktemp)"
  render_nginx_site > "$tmp"

  if [ -f "$NGINX_SITE_AVAILABLE" ] && cmp -s "$tmp" "$NGINX_SITE_AVAILABLE"; then
    log "конфигурация сайта уже актуальна: $NGINX_SITE_AVAILABLE"
    rm -f "$tmp"
  else
    log "обновление конфигурации сайта: $NGINX_SITE_AVAILABLE"
    install -m 0644 "$tmp" "$NGINX_SITE_AVAILABLE"
    rm -f "$tmp"
    changed="true"
  fi

  if [ ! -e "$NGINX_SITE_ENABLED" ]; then
    ln -sf "$NGINX_SITE_AVAILABLE" "$NGINX_SITE_ENABLED"
    log "сайт включён: $NGINX_SITE_ENABLED"
    changed="true"
  fi

  [ "$changed" = "true" ]
}

# Отключает дефолтный сайт дистрибутива, который слушает :80 с server_name _
# и конфликтует с нашим server-блоком. Возвращает 0, если что-то отключено.
disable_default_nginx_site() {
  local changed="false" site
  for site in /etc/nginx/sites-enabled/default /etc/nginx/conf.d/default.conf; do
    if [ -e "$site" ]; then
      rm -f "$site"
      log "дефолтный сайт отключён: $site"
      changed="true"
    fi
  done
  [ "$changed" = "true" ]
}

nginx_validate() {
  log "проверка конфигурации: nginx -t"
  nginx -t
}

reload_nginx() {
  log "перезагрузка Nginx: systemctl reload nginx"
  retry systemctl reload nginx
}

# Включает автозапуск и поднимает сервис. Повторный вызов — no-op.
ensure_nginx_service() {
  if systemctl is-enabled nginx >/dev/null 2>&1 && systemctl is-active nginx >/dev/null 2>&1; then
    log "сервис nginx уже enabled и active"
    return 0
  fi
  retry systemctl enable --now nginx
}

# --- Безопасное применение vhost выбранного профиля ---

# Сохраняет текущее содержимое vhost профиля, чтобы при невалидной новой
# конфигурации вернуть его на место. Пустой файл до записи означает, что vhost
# создаётся впервые: тогда откат удаляет созданные файлы, а не оставляет
# сломанный конфиг. Резервная копия касается только vhost профиля, поэтому
# vhost другого продукта (например, Medical Parser) не затрагивается.
NGINX_SITE_BACKUP=""

backup_nginx_site() {
  NGINX_SITE_BACKUP=""
  if [ -f "$NGINX_SITE_AVAILABLE" ]; then
    NGINX_SITE_BACKUP="$(mktemp)"
    cp "$NGINX_SITE_AVAILABLE" "$NGINX_SITE_BACKUP"
  fi
}

restore_nginx_site() {
  if [ -n "$NGINX_SITE_BACKUP" ]; then
    cp "$NGINX_SITE_BACKUP" "$NGINX_SITE_AVAILABLE"
    rm -f "$NGINX_SITE_BACKUP"
  else
    rm -f "$NGINX_SITE_AVAILABLE" "$NGINX_SITE_ENABLED"
  fi
  NGINX_SITE_BACKUP=""
}

# Рендерит server-блок профиля, пишет его только при изменении, проверяет
# `nginx -t` и перезагружает Nginx. Если новая конфигурация невалидна, vhost
# профиля восстанавливается, а Nginx не перезагружается, поэтому сломанный
# конфиг не попадает в память сервиса и не влияет на vhost другого продукта.
apply_nginx_site() {
  backup_nginx_site
  local changed="false"
  if ensure_nginx_site; then
    changed="true"
  fi
  if disable_default_nginx_site; then
    changed="true"
  fi
  if ! nginx_validate; then
    log "provision: конфигурация Nginx невалидна — восстанавливаю предыдущий vhost" >&2
    restore_nginx_site
    nginx_validate >/dev/null 2>&1 || log "provision: предыдущая конфигурация Nginx также невалидна" >&2
    return 1
  fi
  if [ "$changed" = "true" ]; then
    reload_nginx
  else
    log "конфигурация Nginx уже актуальна — перезагрузка не требуется"
  fi
}

# Каталог резервных копий заменяемых vhost.
nginx_backup_dir() {
  printf '%s' "$NGINX_BACKUP_DIR"
}

# Заменяет единственный сгенерированный provisioning-скриптом конфликтующий
# vhost домена на vhost текущего профиля. Перед изменениями сохраняет
# резервные копии конфликтующего и существующего целевого vhost и состояние
# ссылок sites-enabled (каталог копий лежит вне путей, включаемых Nginx, чтобы
# копии не стали активными vhost). При ошибке записи, проверки или перезагрузки
# восстанавливает исходное состояние и возвращает ненулевой код.
replace_conflicting_nginx_vhost() {
  local conflict="$CONFLICT_VHOST_FILE"
  local backup_dir stamp backup_conflict backup_target="" links_record link
  backup_dir="$(nginx_backup_dir)"
  stamp="$(date +%Y%m%d%H%M%S)"
  mkdir -p "$backup_dir"
  backup_conflict="$backup_dir/$stamp-conflict-$(basename "$conflict")"
  cp -a "$conflict" "$backup_conflict"
  if [ -f "$NGINX_SITE_AVAILABLE" ]; then
    backup_target="$backup_dir/$stamp-target-$(basename "$NGINX_SITE_AVAILABLE")"
    cp -a "$NGINX_SITE_AVAILABLE" "$backup_target"
  fi
  links_record="$backup_dir/$stamp-enabled-links.txt"
  : > "$links_record"
  for link in "${CONFLICT_ENABLED_LINKS[@]}"; do
    printf '%s -> %s\n' "$link" "$(readlink "$link" 2>/dev/null || printf '%s' "$link")" >> "$links_record"
  done
  log "резервная копия заменяемого vhost: $backup_conflict (ссылки: $links_record)"

  # Удаляем конфликтующий vhost и относящиеся к нему ссылки, затем штатным
  # механизмом provisioning генерируем и включаем vhost текущего профиля.
  rm -f "$conflict"
  for link in "${CONFLICT_ENABLED_LINKS[@]}"; do
    rm -f "$link"
  done

  if apply_nginx_site; then
    log "конфликтующий vhost $conflict заменён на $NGINX_SITE_AVAILABLE (upstream $NGINX_UPSTREAM)"
    return 0
  fi

  log "provision: замена vhost не удалась — восстанавливаю исходные файлы и ссылки" >&2
  cp -a "$backup_conflict" "$conflict"
  for link in "${CONFLICT_ENABLED_LINKS[@]}"; do
    ln -sfn "$conflict" "$link"
  done
  if [ -n "$backup_target" ]; then
    cp -a "$backup_target" "$NGINX_SITE_AVAILABLE"
  else
    rm -f "$NGINX_SITE_AVAILABLE" "$NGINX_SITE_ENABLED"
  fi
  if nginx_validate >/dev/null 2>&1; then
    if reload_nginx >/dev/null 2>&1; then
      log "provision: откат выполнен — исходная конфигурация Nginx восстановлена и перезагружена" >&2
    else
      log "provision: откат выполнен, но перезагрузить Nginx не удалось" >&2
    fi
  else
    log "provision: откат выполнен, но восстановленная конфигурация Nginx невалидна" >&2
  fi
  return 1
}

module_nginx() {
  log "== шаг: nginx =="

  # Пробный прогон ничего не меняет и не требует домена: его может не быть
  # при запуске `STEP=all` по умолчанию.
  if is_dry_run; then
    if nginx_installed; then
      log "Nginx уже установлен: $(nginx -v 2>&1)"
    else
      log "[dry-run] системный Nginx не установлен — будет установлен пакет nginx"
    fi
    if [ -n "$DOMAIN" ] && resolve_conflict; then
      log "[dry-run] домен $DOMAIN обслуживается конфликтующим vhost: $CONFLICT_VHOST_FILE"
      log "[dry-run] замена: $CONFLICT_VHOST_FILE → $NGINX_SITE_AVAILABLE (upstream $NGINX_UPSTREAM)"
      if [ "${#CONFLICT_ENABLED_LINKS[@]}" -gt 0 ]; then
        log "[dry-run] будут удалены ссылки sites-enabled: ${CONFLICT_ENABLED_LINKS[*]}"
      fi
      log "[dry-run] резервные копии сохраняются в $NGINX_BACKUP_DIR; файлы и ссылки не изменяются, Nginx не перезагружается"
    fi
    log "[dry-run] конфигурация reverse proxy на $NGINX_UPSTREAM для ${DOMAIN:-<домен не задан>} не изменена"
    return 0
  fi

  # Изменяющая ветка требует домен для `server_name` и его валидность.
  if [ -z "$DOMAIN" ]; then
    log "provision: для шага nginx нужен параметр --domain" >&2
    return 1
  fi
  validate_domain "$DOMAIN" || return 1

  require_root || return 1

  if nginx_installed; then
    log "Nginx уже установлен: $(nginx -v 2>&1)"
  else
    install_nginx
  fi

  ensure_nginx_service

  local rc=1
  if [ "$REPLACE_NGINX_VHOST" = "true" ]; then
    if resolve_conflict; then
      rc=0
    else
      rc=$?
    fi
  fi
  case "$rc" in
    0) replace_conflicting_nginx_vhost || return 1 ;;
    1) apply_nginx_site || return 1 ;;
    *) return 1 ;;
  esac
}

# --- Шаг tls: сертификат Let's Encrypt, редирект HTTP→HTTPS, автопродление, HSTS. ---

certbot_installed() {
  command -v certbot >/dev/null 2>&1
}

install_certbot() {
  apt_retry update
  apt_retry install -y certbot
}

# Имя сертификата и каталог live выводятся из домена: повторный выпуск обновляет
# тот же сертификат, а не создаёт новый.
tls_cert_name() {
  printf '%s' "$DOMAIN"
}

tls_certificate_dir() {
  printf '%s/%s' "$LETSENCRYPT_LIVE_DIR" "$(tls_cert_name)"
}

# Сертификат считается готовым, когда есть полная цепочка и ключ и срок действия
# не истёк. Проверка через openssl не требует сети, поэтому повторный прогон
# шага не выпускает сертификат заново.
tls_certificate_valid() {
  local dir fullchain
  dir="$(tls_certificate_dir)"
  fullchain="$dir/fullchain.pem"
  [ -f "$fullchain" ] || return 1
  [ -f "$dir/privkey.pem" ] || return 1
  command -v openssl >/dev/null 2>&1 || return 1
  openssl x509 -noout -checkend 0 -in "$fullchain" >/dev/null 2>&1
}

# A-записи домена через системный резолвер, по одному адресу в строке.
tls_resolve_ipv4() {
  getent ahostsv4 "$DOMAIN" 2>/dev/null | awk '{print $1}' | sort -u || true
}

# Адреса сервера: явное TLS_PUBLIC_IP, адреса интерфейсов. Публичный адрес за
# NAT (например, Yandex Cloud) на интерфейсе не виден, поэтому его задают
# переменной TLS_PUBLIC_IP.
tls_local_addresses() {
  {
    if [ -n "$TLS_PUBLIC_IP" ]; then
      printf '%s\n' "$TLS_PUBLIC_IP"
    fi
    hostname -I 2>/dev/null || true
    ip -4 -o addr show 2>/dev/null | awk '{print $4}' | cut -d/ -f1 || true
  } | tr ' ' '\n' | grep -E '^[0-9]+(\.[0-9]+){3}$' | sort -u || true
}

# Предпроверка DNS: домен должен разрешаться и указывать на этот сервер. Если
# адреса сервера определить не удалось или совпадения нет (частные адреса за
# NAT), проверка ограничивается резолвингом — фактическую принадлежность
# подтверждает HTTP-проба ниже.
tls_dns_precheck() {
  local resolved local_addrs addr
  resolved="$(tls_resolve_ipv4)"
  if [ -z "$resolved" ]; then
    log "provision: домен $DOMAIN не разрешается в A-запись — проверьте DNS" >&2
    return 1
  fi

  local_addrs="$(tls_local_addresses)"
  if [ -z "$local_addrs" ]; then
    log "внимание: адреса сервера не определены — DNS-предпроверка ограничена резолвингом" >&2
    return 0
  fi

  while IFS= read -r addr; do
    [ -n "$addr" ] || continue
    if printf '%s\n' "$local_addrs" | grep -qxF "$addr"; then
      log "предпроверка: DNS $DOMAIN указывает на адрес сервера ($addr)"
      return 0
    fi
  done <<<"$resolved"

  if [ -n "$TLS_PUBLIC_IP" ]; then
    log "provision: DNS $DOMAIN не указывает на TLS_PUBLIC_IP=$TLS_PUBLIC_IP" >&2
    return 1
  fi

  log "внимание: DNS $DOMAIN ($(printf '%s' "$resolved" | tr '\n' ' ')) не совпал с адресами сервера — доступность подтвердит HTTP-проба" >&2
}

# Предпроверка порта 80: ACME HTTP-01 требует, чтобы запрос по домену на :80
# доходил до этого сервера. Любой HTTP-ответ считается успехом — важен
# установленный сеанс, а не статус (приложение может быть ещё не поднято).
# Предпочитается curl; если его нет (минимальный сервер), используется TCP-
# соединение средствами bash.
tls_http_precheck() {
  if command -v curl >/dev/null 2>&1; then
    if ! curl -sS -o /dev/null --connect-timeout 5 --max-time 15 "http://$DOMAIN/"; then
      log "provision: порт 80 домена $DOMAIN недоступен для ACME HTTP-01" >&2
      return 1
    fi
  elif ! (exec 3<>"/dev/tcp/$DOMAIN/80") 2>/dev/null; then
    log "provision: порт 80 домена $DOMAIN недоступен для ACME HTTP-01" >&2
    return 1
  fi
  log "предпроверка: порт 80 домена $DOMAIN доступен"
}

# Шаг tls опирается на системный Nginx (шаг nginx): без него ACME HTTP-01 не
# пройдёт, а TLS-блок некуда добавить. Отсутствие Nginx — понятная ошибка до
# любых изменений.
tls_nginx_precheck() {
  if ! nginx_installed; then
    log "provision: для шага tls нужен системный Nginx — сначала выполните шаг nginx" >&2
    return 1
  fi
}

# Предпроверки выполняются до любых изменений: без корректного DNS, Nginx и
# открытого :80 выпуск заведомо не пройдёт, поэтому шаг останавливается с
# понятной ошибкой, не оставляя частичных мутаций.
tls_precheck() {
  tls_dns_precheck || return 1
  tls_nginx_precheck || return 1
  tls_http_precheck || return 1
}

# Выпускает сертификат через ACME HTTP-01 с webroot. E-mail для регистрации
# берётся из TLS_EMAIL; без него аккаунт создаётся без адреса.
issue_certificate() {
  local args=(
    certonly --webroot -w "$TLS_WEBROOT"
    -d "$DOMAIN" --cert-name "$(tls_cert_name)"
    --non-interactive --agree-tos --keep-until-expiring
  )
  if [ -n "$TLS_EMAIL" ]; then
    args+=(--email "$TLS_EMAIL")
  else
    args+=(--register-unsafely-without-email)
  fi
  install -d -m 0755 "$TLS_WEBROOT/.well-known/acme-challenge"
  log "выпуск сертификата Let's Encrypt для $DOMAIN"
  retry certbot "${args[@]}"
  tls_certificate_valid
}

# certbot вызывает хук только при реальном продлении; он перезагружает Nginx,
# чтобы новый сертификат попал в память, а не остался старым до перезапуска.
renew_hook_content() {
  cat <<'EOF'
#!/usr/bin/env bash
# Перезагружает системный Nginx после успешного продления сертификата.
set -euo pipefail
systemctl reload nginx
EOF
}

ensure_renew_hook() {
  if install_file_if_changed "$CERTBOT_RENEW_HOOK" "$(renew_hook_content)" 0755; then
    log "обновлён renew-hook: $CERTBOT_RENEW_HOOK"
  else
    log "renew-hook уже актуален: $CERTBOT_RENEW_HOOK"
  fi
}

# Таймер автопродления из пакета certbot. Без него сертификат истечёт, поэтому
# его отсутствие — ошибка шага.
ensure_certbot_timer() {
  if ! systemctl cat "$CERTBOT_TIMER" >/dev/null 2>&1; then
    log "provision: не найден systemd-таймер $CERTBOT_TIMER — автопродление не настроено" >&2
    return 1
  fi
  if systemctl is-enabled "$CERTBOT_TIMER" >/dev/null 2>&1 \
    && systemctl is-active "$CERTBOT_TIMER" >/dev/null 2>&1; then
    log "таймер автопродления уже включён: $CERTBOT_TIMER"
    return 0
  fi
  retry systemctl enable --now "$CERTBOT_TIMER"
  log "таймер автопродления включён: $CERTBOT_TIMER"
}

verify_renewal() {
  log "проверка автопродления: certbot renew --dry-run"
  certbot renew --dry-run
}

# Проверка HTTPS: успешное TLS-соединение с доменом. Только после неё в конфиг
# добавляется HSTS. Предпочитается curl; без него используется openssl.
tls_https_verified() {
  if command -v curl >/dev/null 2>&1; then
    curl -sS -o /dev/null --connect-timeout 5 --max-time 15 "https://$DOMAIN/"
    return
  fi
  openssl s_client -connect "$DOMAIN:443" -servername "$DOMAIN" </dev/null >/dev/null 2>&1
}

hsts_present() {
  grep -q "Strict-Transport-Security" "$NGINX_SITE_AVAILABLE" 2>/dev/null
}

module_tls() {
  log "== шаг: tls =="

  # Пробный прогон ничего не меняет и не требует домена.
  if is_dry_run; then
    if [ -n "$DOMAIN" ] && tls_certificate_valid; then
      log "[dry-run] сертификат для $DOMAIN действителен — выпуск не требуется"
    else
      log "[dry-run] сертификат для ${DOMAIN:-<домен не задан>} будет выпущен через certbot"
    fi
    log "[dry-run] редирект HTTP→HTTPS, HSTS и renew-hook не изменялись"
    return 0
  fi

  if [ -z "$DOMAIN" ]; then
    log "provision: для шага tls нужен параметр --domain" >&2
    return 1
  fi
  validate_domain "$DOMAIN" || return 1

  # Предпроверка до любых изменений.
  tls_precheck || return 1

  require_root || return 1

  if ! certbot_installed; then
    install_certbot
  fi

  # HSTS выставляется только после успешной проверки HTTPS, поэтому решение о
  # заголовке принимается до первого рендера: при действительном сертификате и
  # отсутствии HSTS в конфиге первый рендер идёт без него. Иначе заголовок
  # попал бы в конфиг (и в память Nginx) ещё до проверки HTTPS.
  if hsts_present; then
    RENDER_HSTS="true"
  else
    RENDER_HSTS="false"
  fi

  # HTTP-блок с ACME-локацией должен быть на месте до выпуска сертификата.
  apply_nginx_site || return 1

  if tls_certificate_valid; then
    log "сертификат для $DOMAIN уже действителен: $(tls_certificate_dir)"
  else
    issue_certificate
  fi

  apply_nginx_site || return 1

  if ! tls_https_verified; then
    log "provision: HTTPS для $DOMAIN не отвечает — HSTS не включается" >&2
    return 1
  fi
  if [ "$RENDER_HSTS" = "true" ]; then
    log "HTTPS для $DOMAIN отвечает, HSTS уже включён"
  else
    log "HTTPS для $DOMAIN отвечает — включаем HSTS"
    RENDER_HSTS="true"
    apply_nginx_site || return 1
  fi

  ensure_renew_hook
  ensure_certbot_timer
  verify_renewal

  log "TLS-сертификат, редирект HTTP→HTTPS, автопродление и HSTS настроены"
}

# --- Шаг logs: ротация логов Docker, синхронизация времени, мониторинг диска. ---

# Проверяет значение по регулярному выражению POSIX ERE и завершается ошибкой с
# понятным сообщением, если оно не совпадает. Значения подставляются в
# daemon.json и в генерируемый скрипт, поэтому невалидный ввод отсекается до
# любой записи — иначе «кавычка» в JSON ломает daemon.json, а нечисловой порог
# молча отключает оповещение.
validate_value() {
  local name="$1" value="$2" pattern="$3" hint="$4"
  # `[[ =~ ]]` сопоставляет всю строку целиком (включая переводы строк), поэтому
  # многострочное значение не может проскочить построчное совпадение grep.
  if ! [[ "$value" =~ $pattern ]]; then
    log "provision: неверное значение $name='$value' (${hint})" >&2
    return 1
  fi
}

# Валидация параметров шага logs до изменений на сервере:
#   * DISK_USAGE_THRESHOLD — целое число 1..100 (проценты);
#   * LOG_MAX_SIZE — размер вида 10m/1g/500k или число байт;
#   * LOG_MAX_FILE — целое число больше 0;
#   * DISK_PATH — абсолютный путь без кавычек и спецсимволов (подставляется в
#     генерируемый скрипт, исполняемый от root по таймеру).
validate_logs_config() {
  validate_value DISK_USAGE_THRESHOLD "$DISK_USAGE_THRESHOLD" '^(100|[1-9][0-9]?)$' 'целое число 1..100' || return 1
  validate_value LOG_MAX_SIZE "$LOG_MAX_SIZE" '^[1-9][0-9]*[kKmMgG]?$' 'размер вида 10m, 1g или число байт' || return 1
  validate_value LOG_MAX_FILE "$LOG_MAX_FILE" '^[1-9][0-9]*$' 'целое число больше 0' || return 1
  validate_value DISK_PATH "$DISK_PATH" '^/[A-Za-z0-9._/-]*$' 'абсолютный путь без кавычек и спецсимволов'
}

# Устанавливает файл только при отличии содержимого (идемпотентность). Возвращает
# 0, если файл был создан или изменён, и 1, если он уже актуален. Запись идёт
# через временный файл в том же каталоге, поэтому прерывание не оставит
# частично записанный файл.
install_file_if_changed() {
  local path="$1" content="$2" mode="$3" dir tmp
  dir="$(dirname "$path")"
  if [ -f "$path" ] && [ "$(cat "$path")" = "$content" ]; then
    return 1
  fi
  install -d -m 0755 "$dir"
  tmp="$(mktemp "$dir/.provision.XXXXXX")"
  printf '%s\n' "$content" > "$tmp"
  chmod "$mode" "$tmp"
  mv "$tmp" "$path"
  return 0
}

# python3 нужен для безопасного объединения daemon.json; ставится из
# репозитория дистрибутива, если отсутствует.
ensure_python3() {
  if command -v python3 >/dev/null 2>&1; then
    return 0
  fi
  apt_retry install -y python3
}

# Объединяет настройки ротации в существующий daemon.json, сохраняя остальные
# ключи (registry-mirrors, insecure-registries, data-root, live-restore и т. п.),
# поэтому прогон шага не может «срезать» чужую конфигурацию и уронить контейнер.
# Печатает итоговый JSON и завершается с кодом 0, если файл нужно изменить, и с
# кодом 10, если содержимое уже соответствует желаемому (сравнение идёт по
# разобранному JSON, поэтому форматирование не вызывает лишних перезапусков).
# При невалидном существующем JSON возвращает код 1, не затирая конфиг.
merge_daemon_json() {
  python3 - "$DOCKER_DAEMON_JSON" "$LOG_MAX_SIZE" "$LOG_MAX_FILE" <<'PY'
import json
import sys

path, max_size, max_file = sys.argv[1], sys.argv[2], sys.argv[3]
try:
    with open(path, encoding="utf-8") as handle:
        current = json.load(handle)
except FileNotFoundError:
    current = {}
except (ValueError, OSError) as error:
    sys.stderr.write("provision: не удалось прочитать %s как JSON: %s\n" % (path, error))
    sys.exit(1)

if not isinstance(current, dict):
    sys.stderr.write("provision: %s должен содержать JSON-объект\n" % path)
    sys.exit(1)

merged = dict(current)
merged["log-driver"] = "json-file"
opts = merged.get("log-opts")
if not isinstance(opts, dict):
    opts = {}
opts = dict(opts)
opts["max-size"] = max_size
opts["max-file"] = max_file
merged["log-opts"] = opts

if merged == current:
    sys.exit(10)

json.dump(merged, sys.stdout, indent=2, ensure_ascii=False)
sys.stdout.write("\n")
PY
}

# Флаг перезапуска docker выставляется только при реальном изменении
# daemon.json, поэтому повторный прогон не трогает работающий контейнер.
DAEMON_JSON_CHANGED="false"

ensure_daemon_json() {
  ensure_python3 || return 1
  local merged rc
  merged="$(merge_daemon_json)" && rc=0 || rc=$?
  case "$rc" in
    0)
      if install_file_if_changed "$DOCKER_DAEMON_JSON" "$merged" 0644; then
        log "обновлён $DOCKER_DAEMON_JSON (json-file, max-size=${LOG_MAX_SIZE}, max-file=${LOG_MAX_FILE})"
        DAEMON_JSON_CHANGED="true"
      fi
      ;;
    10)
      log "$DOCKER_DAEMON_JSON уже настроен — изменения не требуются"
      ;;
    *)
      log "provision: не удалось объединить $DOCKER_DAEMON_JSON (код $rc)" >&2
      return 1
      ;;
  esac
}

# Docker перезапускается только при изменении daemon.json: перезапуск прерывает
# работу контейнера, поэтому лишние перезапуски недопустимы.
restart_docker_if_changed() {
  if [ "$DAEMON_JSON_CHANGED" != "true" ]; then
    log "daemon.json без изменений — перезапуск docker не требуется"
    return 0
  fi
  if ! systemctl cat docker.service >/dev/null 2>&1; then
    log "сервис docker не найден — перезапуск пропущен (применится при установке)"
    return 0
  fi
  log "перезапуск docker для применения ротации логов"
  retry systemctl restart docker
}

# Юнит синхронизации времени: предпочитается systemd-timesyncd, иначе chrony.
# Печатает имя юнита или завершается ошибкой, если ни одного нет.
time_sync_unit() {
  local unit
  for unit in systemd-timesyncd.service chrony.service chronyd.service; do
    if systemctl cat "$unit" >/dev/null 2>&1; then
      printf '%s' "$unit"
      return 0
    fi
  done
  return 1
}

# Включает синхронизацию времени и проверяет её состояние через timedatectl.
# Рассинхрон времени ломает TLS/ACME, поэтому сервис обязательно enabled и active.
# Мгновенная синхронизация после включения может ещё не подтверждаться — это
# лишь предупреждение, а не ошибка шага.
ensure_time_sync() {
  local unit
  if ! unit="$(time_sync_unit)"; then
    log "provision: не найден сервис синхронизации времени (systemd-timesyncd/chrony)" >&2
    return 1
  fi
  if systemctl is-enabled "$unit" >/dev/null 2>&1 && systemctl is-active "$unit" >/dev/null 2>&1; then
    log "синхронизация времени уже настроена: $unit"
  else
    retry systemctl enable --now "$unit"
    log "синхронизация времени включена: $unit"
  fi
  if command -v timedatectl >/dev/null 2>&1 \
    && [ "$(timedatectl show -p NTPSynchronized --value 2>/dev/null || true)" != "yes" ]; then
    log "внимание: timedatectl ещё не подтверждает синхронизацию времени" >&2
  fi
}

# Скрипт проверки заполнения диска: при достижении порога пишет предупреждение в
# syslog (`logger`) и на консоль (`wall`), а также завершается с ошибкой, поэтому
# срабатывание видно в `systemctl --failed`. Порог и точка монтирования
# подставляются при провижининге.
disk_check_script_content() {
  cat <<EOF
#!/usr/bin/env bash
# Проверка заполнения диска для confidentscan. Управляется systemd-таймером
# ${DISK_CHECK_TIMER}; при достижении порога оповещает через syslog.
set -euo pipefail
threshold="${DISK_USAGE_THRESHOLD}"
path="${DISK_PATH}"
# `|| true` внутри подстановки: иначе при ненулевом коде df `set -e` вместе с
# `pipefail` оборвал бы скрипт до проверки ниже, и инцидент остался бы без
# сообщения в syslog.
usage="\$(df -P "\$path" | awk 'NR==2 {gsub(/%/, "", \$5); print \$5}' || true)"
# Нечисловой вывод df — это тоже инцидент: без явной проверки сравнение ниже
# напечатало бы «integer expected» и молча ушло в ветку без оповещения.
if ! printf '%s' "\$usage" | grep -qE '^[0-9]+\$'; then
  logger -t confidentscan-disk "confidentscan: не удалось определить заполнение диска \$path" || true
  exit 1
fi
if [ "\${usage:-0}" -ge "\$threshold" ]; then
  message="confidentscan: диск \$path заполнен на \${usage}% (порог \${threshold}%)"
  logger -t confidentscan-disk "\$message" || true
  wall "\$message" 2>/dev/null || true
  exit 1
fi
exit 0
EOF
}

disk_check_service_content() {
  cat <<EOF
[Unit]
Description=confidentscan: проверка заполнения диска

[Service]
Type=oneshot
ExecStart=${DISK_CHECK_SCRIPT}
EOF
}

disk_check_timer_content() {
  cat <<EOF
[Unit]
Description=confidentscan: периодическая проверка заполнения диска

[Timer]
OnCalendar=hourly
Persistent=true

[Install]
WantedBy=timers.target
EOF
}

# Ставит скрипт проверки диска и systemd-таймер, перезагружая конфигурацию
# systemd только при изменении файлов, и включает таймер (повторный вызов —
# no-op).
ensure_disk_monitoring() {
  local changed="false"
  if install_file_if_changed "$DISK_CHECK_SCRIPT" "$(disk_check_script_content)" 0755; then
    log "обновлён скрипт проверки диска: $DISK_CHECK_SCRIPT"
    changed="true"
  fi
  if install_file_if_changed "$SYSTEMD_UNIT_DIR/$DISK_CHECK_SERVICE" "$(disk_check_service_content)" 0644; then
    changed="true"
  fi
  if install_file_if_changed "$SYSTEMD_UNIT_DIR/$DISK_CHECK_TIMER" "$(disk_check_timer_content)" 0644; then
    changed="true"
  fi
  if [ "$changed" = "true" ]; then
    systemctl daemon-reload
  fi
  if systemctl is-enabled "$DISK_CHECK_TIMER" >/dev/null 2>&1 \
    && systemctl is-active "$DISK_CHECK_TIMER" >/dev/null 2>&1; then
    log "мониторинг диска уже включён: $DISK_CHECK_TIMER"
  else
    retry systemctl enable --now "$DISK_CHECK_TIMER"
    log "мониторинг диска включён: $DISK_CHECK_TIMER (порог ${DISK_USAGE_THRESHOLD}%)"
  fi
}

# Ротация системных логов Nginx и каталога деплоя на хосте. Логи контейнеров
# ротирует сам Docker по daemon.json, поэтому logrotate нужен только для файлов
# на сервере; отсутствующие файлы не считаются ошибкой (`missingok`).
logrotate_content() {
  cat <<EOF
${DEPLOY_PATH}/logs/*.log /var/log/nginx/*.log {
    weekly
    rotate 4
    compress
    delaycompress
    missingok
    notifempty
    create 0640 root adm
    sharedscripts
    postrotate
        [ -f /run/nginx.pid ] && kill -USR1 "\$(cat /run/nginx.pid)" 2>/dev/null || true
    endscript
}
EOF
}

ensure_logrotate() {
  if ! command -v logrotate >/dev/null 2>&1; then
    apt_retry install -y logrotate
  fi
  if install_file_if_changed "$LOGROTATE_CONF" "$(logrotate_content)" 0644; then
    log "обновлён конфиг logrotate: $LOGROTATE_CONF"
  else
    log "конфиг logrotate уже актуален: $LOGROTATE_CONF"
  fi
}

module_logs() {
  log "== шаг: logs =="

  validate_logs_config || return 1

  if is_dry_run; then
    log "[dry-run] $DOCKER_DAEMON_JSON получил бы json-file max-size=${LOG_MAX_SIZE} max-file=${LOG_MAX_FILE}"
    log "[dry-run] синхронизация времени (systemd-timesyncd/chrony) не настраивалась"
    log "[dry-run] мониторинг диска (порог ${DISK_USAGE_THRESHOLD}%) не настраивался"
    log "[dry-run] конфиг logrotate $LOGROTATE_CONF не записывался"
    return 0
  fi

  require_root || return 1
  ensure_daemon_json
  restart_docker_if_changed
  ensure_time_sync
  ensure_disk_monitoring
  ensure_logrotate
  log "ротация логов Docker, время и мониторинг диска настроены"
}

run_step() {
  if ! step_allowed "$1"; then
    log "provision: шаг '$1' недоступен для профиля '$PROFILE'" >&2
    exit 2
  fi
  case "$1" in
    docker) module_docker ;;
    registry) module_registry ;;
    deploydir) module_deploydir ;;
    testdata) module_testdata ;;
    nginx) module_nginx ;;
    tls) module_tls ;;
    logs) module_logs ;;
    *) log "provision: неизвестный шаг: $1" >&2; exit 2 ;;
  esac
}

run_all() {
  local step
  for step in $(profile_steps); do
    run_step "$step"
  done
}

main() {
  acquire_lock
  select_profile
  validate_profile_isolation || exit 1
  log "provision: шаг=$STEP профиль=$PROFILE dry-run=$DRY_RUN deploy-path=$DEPLOY_PATH"
  if [ "$STEP" = "all" ]; then
    run_all
  else
    run_step "$STEP"
  fi
  log "provision: готово"
}

main "$@"
