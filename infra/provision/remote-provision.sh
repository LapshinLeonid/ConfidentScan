#!/usr/bin/env sh
#
# Логика кубика `remote-provision` из `.sourcecraft/ci.yaml`. Кубик запускает
# этот файл в контейнере `alpine`; параметры приходят переменными окружения из
# задания `provision-vds` (секреты окружения `production`).
#
# Скрипт передаёт на VDS идемпотентный `infra/provision/provision.sh` через
# stdin, собирает результаты проверок в `provision-report/` и проверяет
# доступность реестра. Приватный ключ пишется во временный файл с правами 600
# и удаляется по завершении (`trap`).
set -euo pipefail

# Повторяет `apk add` при нестабильной сети.
apk_retry() {
  local attempt=1
  until apk add --no-cache "$@"; do
    if [ "$attempt" -ge 3 ]; then
      return 1
    fi
    attempt=$((attempt + 1))
    sleep 5
  done
}
# `git` нужен для локальной проверки `git check-ignore .env` (подтверждение,
# что рабочий `.env` не попадёт в репозиторий).
apk_retry openssh-client curl git

# Временный каталог с ключом удаляется при любом завершении кубика, в том
# числе при ошибке или прерывании.
SSH_DIR="$(mktemp -d)"
trap 'rm -rf "$SSH_DIR"' EXIT

KEY_FILE="$SSH_DIR/id_provision"
umask 077
printf '%s\n' "$SSH_PRIVATE_KEY" > "$KEY_FILE"
chmod 600 "$KEY_FILE"

SSH_PORT="${SSH_PORT:-22}"

# Container Registry ID (the path segment after the `cr.yandex/` host). It is
# the single point of change when switching registries: the default repository
# of the selected profile is derived from it.
REGISTRY_ID="${REGISTRY_ID:-crpkcqhgeamudki4i7cc}"

# Профиль продукта: `medical` — существующая установка Medical Parser (по
# умолчанию), `reader` — второй независимый stack OCR Reader. Профиль
# выбирается до вычисления путей, порта и имён vhost, поэтому на сервер
# передаются только шаблоны этого продукта.
PROFILE="${PROFILE:-medical}"
case "$PROFILE" in
  medical)
    COMPOSE_TEMPLATE="compose.yaml"
    ENV_TEMPLATE=".env.example"
    APP_PORT="${APP_PORT:-8080}"
    IMAGE_NAME="${IMAGE_NAME:-cr.yandex/$REGISTRY_ID/confidentscan-ocr}"
    ;;
  reader)
    COMPOSE_TEMPLATE="compose.ocr-reader.yaml"
    ENV_TEMPLATE=".env.ocr-reader.example"
    APP_PORT="${APP_PORT:-8081}"
    # У Reader собственный репозиторий образа; медицинский `IMAGE_NAME` из
    # общего окружения здесь не используется, чтобы не подставить чужой образ.
    IMAGE_NAME="${OCR_READER_IMAGE_NAME:-cr.yandex/$REGISTRY_ID/ocr-reader}"
    ;;
  *)
    printf 'remote-provision: неизвестный профиль: %s\n' "$PROFILE" >&2
    exit 2
    ;;
esac

# Каталоги тестовых данных OCR-регрессии. Данные содержат медицинские
# сведения, поэтому в артефакт попадают только пути и права каталогов — без
# содержимого. Значения можно переопределить переменными окружения задания.
TEST_DATA_DIR="${TEST_DATA_DIR:-/opt/medical-ocr/test-data/ocr-regression}"
TEST_RESULTS_DIR="${TEST_RESULTS_DIR:-/opt/medical-ocr/test-results/ocr-regression}"

# Домен подставляется в shell-команды на сервере, поэтому допускаем только
# корректное DNS-имя: пробелы, кавычки и метасимволы недопустимы.
if [ -n "${DOMAIN:-}" ] &&
  ! printf '%s' "$DOMAIN" |
    grep -Eq '^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$'; then
  printf 'remote-provision: недопустимый домен: %s\n' "$DOMAIN" >&2
  exit 2
fi

# Ключ хоста принимается при первом подключении (trust on first use).
remote() {
  ssh \
    -p "$SSH_PORT" \
    -i "$KEY_FILE" \
    -o IdentitiesOnly=yes \
    -o StrictHostKeyChecking=accept-new \
    -o BatchMode=yes \
    -o ConnectTimeout=15 \
    "$SSH_USER@$SSH_HOST" "$@"
}

mkdir -p provision-report

# Шаблоны каталога деплоя передаются на сервер отдельно: `compose.yaml`
# (INFRA-03) и образец `.env` читаются модулем deploydir как внешние
# источники, поэтому `compose.yaml` остаётся единственным источником и не
# дублируется в `provision.sh`. Профиль выбирает пару шаблонов своего продукта
# (`compose.ocr-reader.yaml`/`.env.ocr-reader.example` для Reader).
TEMPLATE_DIR="/tmp/confidentscan-provision-templates.$$"
remote "rm -rf '$TEMPLATE_DIR' && mkdir -p '$TEMPLATE_DIR'"
remote "cat > '$TEMPLATE_DIR/compose.yaml'" < "$COMPOSE_TEMPLATE"
remote "cat > '$TEMPLATE_DIR/.env.example'" < "$ENV_TEMPLATE"

# Идемпотентный прогон модулей подготовки на сервере. Изменяющие шаги
# (apt, systemctl, usermod) требуют root, а SSH-пользователь может быть
# не-root, поэтому прогон выполняется через sudo (неинтерактивно). Если
# пользователь уже root, sudo не нужен.
provision_args="--step '$STEP' --profile '$PROFILE' --dry-run '$DRY_RUN' --deploy-path '$DEPLOY_PATH' --deploy-user '$SSH_USER' --domain '$DOMAIN' --image-name '${IMAGE_NAME:-}' --image-tag '${IMAGE_TAG:-}' --compose-source '$TEMPLATE_DIR/compose.yaml' --env-example '$TEMPLATE_DIR/.env.example' --force '${FORCE_OVERWRITE:-false}' --replace-nginx-vhost '${REPLACE_NGINX_VHOST:-false}'"
# Каталоги тестовых данных относятся к медицинскому профилю: Reader их не
# создаёт и не трогает, поэтому аргументы передаются только для medical.
if [ "$PROFILE" = "medical" ]; then
  provision_args="$provision_args --test-data-dir '$TEST_DATA_DIR' --test-results-dir '$TEST_RESULTS_DIR'"
fi
remote "if [ \"\$(id -u)\" -eq 0 ]; then bash -s -- $provision_args; else sudo -n bash -s -- $provision_args; fi" \
  < infra/provision/provision.sh

# Временные шаблоны больше не нужны; ошибка уборки не должна заслонять
# результат самого провижининга.
remote "rm -rf '$TEMPLATE_DIR'" || true

# Сбор результатов проверок в артефакт provision-report/.
# `</dev/null` не даёт SSH-командам сбора прочитать stdin процесса: иначе они
# могут «съесть» ещё не выполненную часть сценария, и он оборвётся.
collect() {
  local name="$1"
  local command="$2"
  {
    printf '$ %s\n' "$command"
    remote "$command" </dev/null 2>&1 || printf '(команда завершилась с ошибкой)\n'
  } > "provision-report/$name.txt"
}

# Дописывает в артефакт результат локальной (выполняемой в чекауте CI)
# проверки — например, что `.env` игнорируется git.
collect_local() {
  local name="$1"
  local command="$2"
  {
    printf '$ %s\n' "$command"
    sh -c "$command" 2>&1 || printf '(команда завершилась с ошибкой)\n'
  } >> "provision-report/$name.txt"
}
collect docker "docker version; docker compose version; systemctl is-enabled docker; systemctl is-active docker"
collect versions "docker --version; docker compose version; nginx -v; certbot --version; uname -a"
# Проверка конфигурации и доступности приложения через reverse proxy. Запрос
# по домену добавляется только когда домен передан, чтобы сбор не падал на
# шагах, где nginx не настраивается. Порт берётся из профиля, поэтому отчёт
# смотрит на loopback-адрес выбранного продукта (8080 или 8081).
nginx_check="nginx -t; curl -fsS http://127.0.0.1:$APP_PORT/healthz"
if [ -n "${DOMAIN:-}" ]; then
  nginx_check="$nginx_check; curl -fsS -o /dev/null -w 'domain http_code=%{http_code}' http://$DOMAIN/; echo"
fi
collect nginx "$nginx_check"
collect timedatectl "timedatectl"
# Результаты шага tls: редирект HTTP→HTTPS, ответ HTTPS с HSTS, срок действия
# сертификата, автопродление и состояние таймера. Запросы по домену и чтение
# сертификата выполняются только когда домен передан.
tls_check="certbot renew --dry-run; systemctl is-enabled certbot.timer; systemctl is-active certbot.timer; systemctl list-timers 'certbot*' --no-pager"
if [ -n "${DOMAIN:-}" ]; then
  tls_check="curl -sSI http://$DOMAIN/; curl -sSI https://$DOMAIN/; openssl x509 -noout -subject -dates -in '/etc/letsencrypt/live/$DOMAIN/fullchain.pem'; $tls_check"
fi
collect tls "$tls_check"
# Параметры ротации логов Docker, состояние синхронизации времени и мониторинга
# диска сохраняются в артефакт provision-report/logs.txt. Ротация и мониторинг
# настраиваются только медицинским профилем, поэтому для Reader проверка не
# собирается.
if [ "$PROFILE" = "medical" ]; then
  collect logs "timedatectl; cat /etc/docker/daemon.json; docker info --format '{{.LoggingDriver}}'; systemctl is-enabled confidentscan-disk-check.timer; systemctl is-active confidentscan-disk-check.timer; systemctl list-timers confidentscan-disk-check.timer --no-pager; ls -l /etc/logrotate.d/confidentscan"
fi

# Результаты шага deploydir: права каталога, валидность compose при заданном
# IMAGE_TAG и проверка, что `.env` не попадёт в git. Проверка git выполняется
# локально, в чекауте CI, поэтому дописывается в тот же артефакт.
collect deploydir "ls -la '$DEPLOY_PATH'; (cd '$DEPLOY_PATH' && docker compose config)"
collect_local deploydir "git check-ignore -v .env"

# Результаты шага testdata: пути и права каталогов тестовых данных и
# результатов. Содержимое каталогов (медицинские документы и эталонный Excel)
# в артефакт не попадает — выводятся только сами каталоги, без рекурсии.
# Reader не создаёт и не трогает медицинские каталоги, поэтому проверка
# выполняется только для профиля medical.
if [ "$PROFILE" = "medical" ]; then
  collect testdata "stat -c '%a %U %G %n' '$TEST_DATA_DIR' '$TEST_RESULTS_DIR'"
fi

# Проверка доступа к реестру: скачивание тестового образа и права файла с
# учётными данными. Значение пароля в артефакт не попадает.
collect registry "docker pull '${IMAGE_NAME:-}:${IMAGE_TAG:-latest}'; stat -c '%a %U %G' ~/.docker/config.json; ls -l ~/.docker/config.json"

# Проверка доступности реестра с повторами. Итог не влияет на успех шага:
# результат сохраняется в артефакт для диагностики.
registry_host="${IMAGE_NAME%%/*}"
curl -fsS --retry 5 --retry-delay 5 --retry-all-errors -o /dev/null \
  "https://${registry_host}/v2/" > provision-report/registry-reachability.txt 2>&1 || true
