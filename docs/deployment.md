# Эксплуатация и развёртывание

Документ описывает фактически реализованные процессы поставки и эксплуатации
двух клиентских приложений репозитория — Medical Parser и OCR Reader. Это
итоговое эксплуатационное руководство: оно объединяет действующие инструкции
по сборке образов, публикации в реестр, провижинингу VDS, развёртыванию,
откату, очистке образов и проверке доступности.

Все значения, команды, имена workflow, пути и порты приведены по текущему
состоянию репозитория (`.sourcecraft/ci.yaml`, `Dockerfile`, `compose.yaml`,
`compose.ocr-reader.yaml`, примеры переменных окружения, `infra/provision/` и
скрипты `scripts/`). Ничего не проверялось на реальных удалённых окружениях:
инструкции описывают конфигурацию репозитория, а не результат прогона.

Назначение приложений и их различия описаны в `README.md`; локальная
разработка, проверки и сборка — в `docs/development.md`; назначение
OCR-ресурсов и порядок их подготовки — в `docs/ocr-assets.md` и
`docs/paddleocr-onnx.md`.

## 1. Общая схема поставки

Оба приложения — клиентские React + TypeScript SPA: OCR и обработка документов
выполняются полностью в браузере пользователя, backend отсутствует, а
инфраструктура только проверяет код, собирает статический bundle, упаковывает
его в Docker-образ, хранит образ в реестре и доставляет конкретную версию на
VDS.

```text
разработчик
  -> SourceCraft CI (.sourcecraft/ci.yaml)
  -> Yandex Container Registry (cr.yandex)
  -> VDS: Docker Compose поднимает контейнер
  -> системный Nginx на VDS терминирует TLS и проксирует на loopback
  -> браузер пользователя (OCR выполняется локально)
```

Приложения поставляются как два независимых stack. Они делят только общие
скрипты поставки и учётную запись реестра, но никогда — репозиторий образов,
каталог деплоя, порт, vhost, окружение или якорь отката. Деплой или откат
одного приложения не может переключить другое.

| Параметр        | Medical Parser                                     | OCR Reader                                  |
| --------------- | -------------------------------------------------- | ------------------------------------------- |
| Docker target   | `production` (последний stage)                     | `confidentscan-production`                  |
| Каталог сборки  | корневой `dist/`                                   | `apps/ocr-reader/dist/`                     |
| Образ           | `cr.yandex/crpkcqhgeamudki4i7cc/confidentscan-ocr` | `cr.yandex/crpkcqhgeamudki4i7cc/ocr-reader` |
| Compose-файл    | `compose.yaml`                                     | `compose.ocr-reader.yaml`                   |
| Образец `.env`  | `.env.example`                                     | `.env.ocr-reader.example`                   |
| Каталог деплоя  | `/opt/confidentscan`                               | `/opt/ocr-reader`                           |
| Compose project | `confidentscan`                                    | `ocr-reader`                                |
| Контейнер       | `ocr-web`                                          | `ocr-reader-web`                            |
| Loopback-порт   | `127.0.0.1:8080`                                   | `127.0.0.1:8081`                            |
| Nginx site      | `confidentscan.conf`                               | `ocr-reader.conf`                           |
| Окружение CD    | `production`                                       | `confidentscan-production`                  |

## 2. Предварительные требования

- **Node.js и npm** — для локальной сборки и скриптов; версии заданы в
  `engines` корневого `package.json`.
- **Python 3** — для подготовки моделей PaddleOCR (`npm run convert:paddleocr`).
- **Docker Engine 24+ и Compose Plugin v2** — на VDS и (для реальной сборки
  образов) на машине сборки. Шаг `docker` провижининга ставит именно эти
  минимальные версии.
- **Системный Nginx** — на VDS, терминирует TLS и проксирует на loopback.
- **Сервисное подключение SourceCraft к Yandex Cloud** — для публикации в
  `cr.yandex` по короткоживущему IAM-токену.
- **Сервисный аккаунт ВМ** с ролью `container-registry.images.puller` на
  реестр — чтобы VDS мог скачивать образы.

## 3. Docker-образы

Единый корневой build context собирает два самостоятельных Nginx-образа. Оба
содержат только свой статический bundle и оба OCR-движка (Tesseract.js и
PaddleOCR), но не содержат Node.js, исходников, тестов, соседнего приложения
или диагностических артефактов. Базовые образы зафиксированы по digest и
доступны как build-arg `NODE_IMAGE` и `NGINX_IMAGE` в `Dockerfile`.

Общий dependency/source stage устанавливает зависимости из единственного
корневого `package-lock.json`, после чего сборка разветвляется на две
независимые ветки:

| Target                     | Workspace build                                       | Проверяемый каталог     | Финальный образ                                |
| -------------------------- | ----------------------------------------------------- | ----------------------- | ---------------------------------------------- |
| `production`               | `npm run build` (Medical Parser)                      | корневой `dist/`        | `production` (последний stage, legacy default) |
| `confidentscan-production` | `npm run build --workspace @confidentscan/ocr-reader` | `apps/ocr-reader/dist/` | `confidentscan-production`                     |

Каждая ветка запускает собственную workspace-сборку, проверку своего bundle
(`npm run verify:ocr-assets`) и аудит на отсутствие внешних CDN, и не зависит
от сборки соседней ветки. Target `production` объявлен последним, поэтому
`docker build .` без `--target` по-прежнему собирает Medical Parser.

Build-arg `VITE_APP_VERSION` подставляет версию релиза в bundle (по умолчанию
`0.0.0-dev`), `VITE_APP_COMMIT` — коммит, из которого собран образ.
`OCR_ASSETS_REQUIRE_PADDLEOCR` по умолчанию равен `1`: без ассетов Tesseract и
PaddleOCR production-сборка не проходит.

Подготовка моделей и строгая сборка обоих образов (нужен Docker; для
статического просмотра сборка не требуется):

```bash
npm run convert:paddleocr
docker build --target production -t confidentscan-medical-parser:local .
docker build --target confidentscan-production -t confidentscan-ocr-reader:local .
sh scripts/verify-ocr-image.sh confidentscan-medical-parser:local
OCR_IMAGE_APP=ocr-reader sh scripts/verify-ocr-image.sh confidentscan-ocr-reader:local
```

`scripts/verify-ocr-image.sh` по умолчанию проверяет Medical Parser и
подтверждает непустой `index.html`, identity приложения, обязательный набор
OCR-файлов. Инструментальные диагностические страницы (`recognition-probe.html`
и `detector-probe.html`) не должны присутствовать ни в одном production-образе.
Приложение выбирается переменной `OCR_IMAGE_APP=medical-parser|ocr-reader`; для
Reader проверка дополнительно требует SEO-файлы и запрещает любые чужие HTML
entrypoints.

Локальная проверка упаковки без VDS и без OCR:

```bash
docker run --rm -p 8080:80 confidentscan-medical-parser:local
docker run --rm -p 8081:80 confidentscan-ocr-reader:local
curl -fsS http://127.0.0.1:8080/healthz
curl -fsS http://127.0.0.1:8081/healthz
```

## 4. Публикация образа в реестр

Публикация выполняется только из CI SourceCraft и только по push релизного
тега: у workflow `release` и `release-ocr-reader` нет триггера
`pull_request`, поэтому из PR-сборки образ в реестр попасть не может.

### 4.1. Реестр и доступ

Базовый реестр — Yandex Container Registry (`cr.yandex`); подходит любой
OCI-совместимый реестр, доступный с VDS. Порядок подключения:

1. создать реестр и репозитории образов (`confidentscan-ocr` и `ocr-reader`);
2. создать сервисный аккаунт с ролью `container-registry.images.pusher` на
   каталог с реестром;
3. создать сервисное подключение к Yandex Cloud в настройках организации или
   репозитория SourceCraft и указать в нём каталог и сервисный аккаунт;
4. указать имя подключения в блоке `tokens` в `.sourcecraft/ci.yaml`;
5. создать секрет репозитория `REGISTRY_ID` со значением идентификатора
   реестра (часть пути после хоста `cr.yandex/`).

Вход в реестр выполняется по короткоживущему IAM-токену под пользователем
`iam`: кубик `get-iam-token` (образ `cr.yandex/sourcecraft/yc-iam`, закреплён
по digest) обменивает токен сервисного подключения на IAM-токен, а
`docker login` получает его через `--password-stdin`. Долгоживущие ключи в
секретах репозитория не хранятся. Идентификатор реестра хранится только в
секрете репозитория `REGISTRY_ID`; глобальная переменная `REGISTRY_ID` в
`.sourcecraft/ci.yaml` читает его через `${{ secrets.REGISTRY_ID }}`, а имена
образов `IMAGE_NAME` и `OCR_READER_IMAGE_NAME` выводятся из неё и совпадают
с путями по умолчанию в `compose.yaml` и `compose.ocr-reader.yaml`. Хост
реестра для `docker login` выводится из имени образа автоматически.

### 4.2. Рабочие процессы публикации

| Workflow             | Запуск                        | Назначение                                             |
| -------------------- | ----------------------------- | ------------------------------------------------------ |
| `release`            | push тега `vX.Y.Z`            | Публикация образа Medical Parser                       |
| `release-ocr-reader` | push тега `ocr-reader-vX.Y.Z` | Публикация образа OCR Reader в собственный репозиторий |

Каждый workflow сначала прогоняет проверки качества (те же переиспользуемые
кубики `lint`, `typecheck`, `unit-tests`, что и `ci`), затем в задании
`publish` собирает образ и публикует три тега:

- `sha-<short-sha>` — привязка к коммиту;
- `vX.Y.Z` — тег релиза;
- `latest` — плавающий тег для ручной проверки; для деплоя не используется.

Reader собирается явным `--target confidentscan-production` и публикуется в
собственный репозиторий; `release` его образ не затрагивает и наоборот. Тег
Reader проверяется строгим шаблоном, `VITE_APP_VERSION` выводится из Git-тега,
а `VITE_APP_COMMIT` — из фактического checkout. Образ проверяется до push
(содержимое и статическая HTTP-доставка), а digest публикуемого образа
печатается в логе запуска, поэтому деплой можно привязать к неизменяемому
артефакту.

### 4.3. Политика хранения в реестре

Чтобы реестр не разрастался, на репозитории образов настраивается lifecycle
policy (для `cr.yandex` — средствами консоли Yandex Cloud):

- удалять теги, на которые не может выполняться откат, только после
  согласованного окна (например, старше 30 дней);
- всегда сохранять минимум текущую и предыдущую версии, чтобы откат оставался
  возможным;
- тег `latest` в деплое не участвует, поэтому его удаление безопасно.

Локальные образы на самом VDS очищаются отдельно (см. раздел «Очистка
образов»).

### 4.4. Ротация учётных данных и смена реестра

Долгоживущие ключи не используются: CI входит по короткоживущему IAM-токену
сервисного подключения, а VDS — по IAM-токену сервисного аккаунта,
привязанного к ВМ, из сервиса метаданных (токен живёт не более 12 часов и
обновляется на каждом прогоне). Ротация сводится к замене сервисного
аккаунта ВМ: создать новый аккаунт с ролью `container-registry.images.puller`,
привязать его к ВМ, прогнать шаг `registry` провижининга и убедиться, что
`~/.docker/config.json` имеет права `600`, после чего отозвать роль у старого
аккаунта.

При смене реестра обновляется одна переменная — `env.REGISTRY_ID` в
`.sourcecraft/ci.yaml` (и, при явном переопределении, значение по умолчанию
`REGISTRY_ID` в `compose.yaml`, `compose.ocr-reader.yaml`, `.env.example` и
`.env.ocr-reader.example`); имена образов выводятся из неё. Дополнительно
меняются сервисное подключение `default-service-connection-2` и роль
`container-registry.images.puller` у сервисного аккаунта ВМ на новый реестр.

### 4.5. Примеры использования сервисного подключения

Сервисное подключение объявляется в глобальной секции `tokens` и даёт кубикам
короткоживущий IAM-токен без хранения долгоживущих ключей в секретах
репозитория:

```yaml
tokens:
  SERVICE_CONNECTION:
    service_connection: default-service-connection-2
    scope: repo
```

Параметры подключения читаются из токена в блоке `env` кубика, а `get-iam-token`
обменивает их на IAM-токен (`cubes.get-iam-token.outputs.IAM_TOKEN`), который
можно использовать, например, с Yandex Cloud CLI:

```yaml
workflows:
  demo-service-connection-workflow:
    tasks:
      - name: demo-task
        cubes:
          - name: get-iam-token
            env:
              ID_TOKEN: ${{ tokens.SERVICE_CONNECTION.id_token }}
              YC_SA_ID: ${{ tokens.SERVICE_CONNECTION.service_account_id }}
            image: cr.yandex/sourcecraft/yc-iam@sha256:b3c89d9c545feded7a335d3afa87011efb130fbd5fd6a762f8db2e111015496b
          - name: yc-cli-demo
            env:
              YC_FOLDER_ID: ${{ tokens.SERVICE_CONNECTION.folder_id }}
              YC_IAM_TOKEN: ${{ cubes.get-iam-token.outputs.IAM_TOKEN }}
            image:
              name: cr.yandex/sourcecraft/yc-cli@sha256:73c90057f9348c83dc3da0566ca4ab3a15b016916e3da155648941dc1d100807
              entrypoint: ''
            script:
              - |
                yc config set folder-id $YC_FOLDER_ID
                yc serverless function list
```

## 5. Провижининг VDS

Первичная подготовка сервера выполняется вручную workflow-ами
`provision-vds` (Medical Parser) и `provision-ocr-reader-vds` (Reader) из
`.sourcecraft/ci.yaml`. Они не привязаны к событиям и запускаются из
интерфейса SourceCraft или командой `src run trigger <workflow>`. Оба
вызывают идемпотентный скрипт `infra/provision/provision.sh`, поэтому
повторный запуск без изменений завершается успешно.

Подключение к серверу идёт по SSH с ключом из окружения (`SSH_HOST`,
`SSH_PORT`, `SSH_USER`, `SSH_PRIVATE_KEY`); приватный ключ пишется во
временный файл с правами `600` и удаляется по завершении. Изменяющие шаги
(`apt`, `systemctl`, `usermod`) требуют root: если `SSH_USER` не root, они
выполняются через беспарольный `sudo -n` (`NOPASSWD`). Перед изменяющим
заданием выполняется неразрушающий dry-run, одновременные прогоны
сериализуются блокировкой, а результаты проверок сохраняются в артефакт
`provision-report/`.

### 5.1. Параметры запуска

`provision-vds` принимает входные параметры:

- `STEP` — шаг подготовки: `all`, `docker`, `registry`, `deploydir`,
  `testdata`, `nginx`, `tls` или `logs`; `all` прогоняет модули по порядку;
- `DRY_RUN` — пробный прогон без изменений (по умолчанию включён);
- `IMAGE_TAG` — необязательное значение для шага доступа к реестру;
- `DOMAIN` — домен приложения; обязателен для изменяющего прогона шагов
  `nginx` и `tls`;
- `FORCE_OVERWRITE` — перезаписать существующие `.env` и `known_hosts` в
  каталоге деплоя.

Полное имя образа `IMAGE_NAME` берётся из глобального `env` в
`.sourcecraft/ci.yaml`; хост реестра и тестовый образ для шага `registry`
выводятся из него автоматически. Каталог деплоя `DEPLOY_PATH` для Medical
Parser задаётся секретом окружения `production`.

`provision-ocr-reader-vds` использует тот же скрипт с профилем `reader` и
принимает `STEP` из набора `all`, `deploydir`, `registry`, `nginx`, `tls`;
каталог `/opt/ocr-reader` фиксирован значением профиля, а не секретом. Тот же
workflow принимает `REPLACE_NGINX_VHOST` — явное согласие заменить ранее
созданный конфликтующий vhost того же домена (по умолчанию `false`). Флаг
независим от `FORCE_OVERWRITE` и не разрешает перезапись `.env`/`known_hosts`.

### 5.2. Шаги Medical Parser

- **`docker`** — идемпотентно устанавливает Docker Engine и Compose Plugin
  (v2) из официального репозитория `download.docker.com` (пакеты `docker-ce`,
  `docker-ce-cli`, `containerd.io`, `docker-buildx-plugin`,
  `docker-compose-plugin`), удаляет конфликтующие distro-пакеты, включает
  автозапуск и добавляет деплой-пользователя в группу `docker`. Минимальные
  версии: Docker Engine `24`, Compose Plugin v2. Отчёт —
  `provision-report/docker.txt`.
- **`registry`** — настраивает доступ VDS к реестру на чтение: выводит хост из
  `IMAGE_NAME`, проверяет пробный `docker pull` и при необходимости выполняет
  `docker login --username iam --password-stdin <host>` по короткоживущему
  IAM-токену сервисного аккаунта ВМ из сервиса метаданных
  (`http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token`,
  заголовок `Metadata-Flavor: Google`). Токен подаётся через stdin и в
  артефакт `provision-report/registry.txt` не попадает. Сервисному аккаунту
  нужна роль `container-registry.images.puller`.
- **`deploydir`** — создаёт `DEPLOY_PATH` (по умолчанию `/opt/confidentscan`,
  права `750`), размещает `compose.yaml` (`644`), `.env` из `.env.example`
  (`600`) и `known_hosts` (`600`). Повторный прогон не перезаписывает рабочие
  `.env` и `known_hosts` без явного `--force true`. Отчёт —
  `provision-report/deploydir.txt`.
- **`testdata`** — готовит каталоги тестовых данных и результатов OCR-
  регрессии (`TEST_DATA_DIR` по умолчанию
  `/opt/medical-ocr/test-data/ocr-regression`, `TEST_RESULTS_DIR` —
  `/opt/medical-ocr/test-results/ocr-regression`, права `700`). Шаг проверяет
  канонические пути и отказывается работать, если каталог лежит внутри web
  root, каталога конфигурации Nginx, webroot ACME, каталога деплоя или
  каталогов `dist`/`public`, и никогда не читает содержимое каталогов. Отчёт —
  `provision-report/testdata.txt`.
- **`nginx`** — устанавливает системный Nginx и настраивает reverse proxy
  внешних запросов на контейнер, опубликованный только на `127.0.0.1:8080`.
  Рендерит server-блок (`server_name <domain>`, `proxy_pass
http://127.0.0.1:8080`, security-заголовки, ACME-локация) в
  `/etc/nginx/sites-available/confidentscan.conf`, включает сайт, отключает
  дефолтный сайт и перезагружает сервис только при изменении конфигурации.
  Изменяющий прогон требует `--domain`. Отчёт — `provision-report/nginx.txt`.
- **`tls`** — идемпотентно выпускает сертификат Let's Encrypt через ACME
  HTTP-01 с webroot `/var/www/certbot`, настраивает редирект HTTP→HTTPS,
  автопродление (renew-hook + `certbot.timer`) и добавляет HSTS только после
  успешной проверки HTTPS. E-mail регистрации берётся из `TLS_EMAIL`;
  ожидаемый публичный адрес для площадок с NAT задаётся `TLS_PUBLIC_IP`.
  Изменяющий прогон требует `--domain`. Отчёт — `provision-report/tls.txt`.
- **`logs`** — настраивает ротацию логов Docker (`json-file`,
  `max-size=10m`, `max-file=3`, согласовано с блоком `logging` в
  `compose.yaml`), синхронизацию времени (`systemd-timesyncd` или `chrony`,
  проверка через `timedatectl`) и часовой мониторинг заполнения диска (порог
  по умолчанию `85%`), а также `logrotate` для системных логов. В
  `/etc/docker/daemon.json` существующие ключи (`registry-mirrors`,
  `insecure-registries`, `data-root`, `live-restore` и т. п.) сохраняются —
  конфиг объединяется, а не перезаписывается целиком; при невалидном
  существующем JSON шаг останавливается с ошибкой, **не затирая файл**, а
  Docker перезапускается **только** при реальном изменении `daemon.json`.
  Параметры (`DISK_USAGE_THRESHOLD` — целое число `1..100`, `LOG_MAX_SIZE`,
  `LOG_MAX_FILE`, `DISK_PATH`) проверяются до изменений. Отчёт —
  `provision-report/logs.txt`.

### 5.3. Шаги OCR Reader (профиль `reader`)

Reader разворачивается на том же хосте, не мигрируя установку Medical Parser.
Для профиля `reader` доступны только шаги `deploydir`, `registry`, `nginx`,
`tls`: общие Docker, certbot и системный Nginx уже установлены медицинским
профилем, а `testdata` и `logs` относятся к медицинским данным и на Reader не
выполняются. Reader не создаёт собственный `known_hosts` и не меняет
SSH-политику Medical Parser. Provisioning отказывается работать, если
каталог, порт, имя сайта или домен совпадают с медицинскими.

Порядок настройки второго поддомена:

1. **DNS**: завести A-запись публичного домена Reader (например,
   `confidentscan.ru`) на публичный адрес VDS.
2. **Свободный порт**: убедиться, что `127.0.0.1:8081` не занят
   (`ss -ltnp | grep 8081`) и что каталог `/opt/ocr-reader` и имя сайта
   `ocr-reader.conf` не используются.
3. **deploydir**: `src run trigger provision-ocr-reader-vds STEP=deploydir
DOMAIN=confidentscan.ru DRY_RUN=false`. На сервере появятся
   `/opt/ocr-reader/compose.yaml` (из `compose.ocr-reader.yaml`) и
   `/opt/ocr-reader/.env` (из `.env.ocr-reader.example`, права `600`).
4. **registry**: `src run trigger provision-ocr-reader-vds STEP=registry
DRY_RUN=false`.
5. **nginx**: `src run trigger provision-ocr-reader-vds STEP=nginx
DOMAIN=confidentscan.ru DRY_RUN=false` — рендерится отдельный vhost
   `ocr-reader.conf` с upstream `127.0.0.1:8081`.
6. **Первый deploy**: из каталога деплоя поднять контейнер Reader
   (`cd /opt/ocr-reader && docker compose pull && docker compose up -d
--remove-orphans`), затем проверить `curl -fsS
http://127.0.0.1:8081/healthz`.
7. **tls**: `src run trigger provision-ocr-reader-vds STEP=tls
DOMAIN=confidentscan.ru DRY_RUN=false` — если ACME-проверка проходит и
   upstream уже отвечает, шаг можно выполнить до первого deploy; vhost и
   сертификат Medical Parser при этом не затрагиваются.

#### Замена конфликтующего vhost (`REPLACE_NGINX_VHOST`)

Если для домена Reader на VDS уже существует чужой vhost (например, ошибочно
созданный `confidentscan.conf` с upstream Medical Parser `127.0.0.1:8080`),
provisioning по умолчанию отказывается работать до записи. Явное согласие на
замену даёт параметр `REPLACE_NGINX_VHOST=true`, который передаётся только в
workflow Reader:

```yaml
STEP: nginx
DOMAIN: confidentscan.ru
DRY_RUN: false
FORCE_OVERWRITE: false
REPLACE_NGINX_VHOST: true
```

Замена выполняется **только на шаге `nginx`** (в том числе внутри `all`) и
затрагивает исключительно однозначно идентифицированный vhost, сгенерированный
provisioning-скриптом и обслуживающий только запрошенный домен (решение
принимается по содержимому файла, а не по его имени). Конфиг с другими
доменами, без маркера генерации, несколько конфликтующих файлов или ссылки на
посторонние vhost приводят к безопасному отказу без изменений. Другие шаги
конфигурацию не трогают; при сохраняющемся конфликте, мешающем операции,
provisioning сообщает о необходимости выполнить шаг `nginx`.

При `DRY_RUN=true` выводится план замены (старый и новый пути, upstream,
ссылки `sites-enabled`), файлы не изменяются и Nginx не перезагружается. При
фактическом применении перед изменениями сохраняются резервные копии
конфликтующего и существующего целевого vhost и состояние ссылок в каталоге
`/var/backups/confidentscan-provision` (вне путей, включаемых Nginx, поэтому
копии не становятся активными vhost). После записи нового vhost выполняется
`nginx -t`, и только при успешной проверке — штатная перезагрузка; при ошибке
записи, проверки или перезагрузки исходные файлы и ссылки восстанавливаются, а
provisioning завершается ошибкой с указанием результата отката. Повторный
запуск с теми же параметрами идемпотентен: если конфликта уже нет, замена не
выполняется. Проверки изоляции Reader (каталог, имя сайта, порт upstream,
домен) и назначение `FORCE_OVERWRITE` при этом сохраняются.

Эталонные конфиги системного Nginx хранятся в репозитории как справочные
примеры: `docs/infra/nginx-vds.conf.example` (Medical Parser),
`docs/infra/nginx-vds-ocr-reader.conf.example` (Reader), конфиг ротации
Docker — `docs/infra/daemon.json.example`.

## 6. Развёртывание

### 6.1. Ручное развёртывание через Docker Compose

На сервере приложение запускается одним контейнером через Docker Compose.
`compose.yaml` и `.env` лежат в каталоге деплоя; для Reader `compose.yaml`
устанавливается из `compose.ocr-reader.yaml` (имя файла в каталоге деплоя
всегда `compose.yaml`). Версия задаётся переменной `IMAGE_TAG`; тег `latest`
для деплоя не используется.

1. Подготовить окружение из образца:

   ```bash
   cp .env.example .env
   # отредактировать .env: задать IMAGE_NAME и IMAGE_TAG
   ```

   `IMAGE_NAME` — полное имя образа без тега, `IMAGE_TAG` — конкретная версия
   (тег релиза или `sha-<short-sha>`). Для Reader образец —
   `.env.ocr-reader.example`.

2. Вытянуть образ и перезапустить сервис:

   ```bash
   docker compose pull
   docker compose up -d --remove-orphans
   ```

3. Проверить состояние контейнера и healthcheck:

   ```bash
   docker compose ps
   curl -fsS http://127.0.0.1:8080/healthz   # Reader: 8081
   ```

Compose-файлы используют форму `${IMAGE_TAG:?...}`: если `IMAGE_TAG` не
задан, `docker compose` завершается ошибкой с понятным сообщением и ничего не
запускает — подмена на `latest` исключена. Контейнер публикуется только на
`127.0.0.1:<port>`; внешний системный Nginx терминирует TLS и проксирует
запросы на этот адрес.

### 6.2. Развёртывание через SourceCraft

Управляемый выпуск на VDS выполняют workflow `deploy-production` (Medical
Parser) и `deploy-confidentscan-production` (Reader). Оба запускаются
**только** механизмом деплоя SourceCraft: у них заданы
`environment: production`/`confidentscan-production` и `deployment_only: true`,
поэтому их нельзя вызвать push-событием, из pull request, по расписанию или
вручную в обход деплоя.

Порядок запуска:

1. убедиться, что релиз или коммит прошёл `ci` (или `release`/`release-ocr-reader`
   для тега): деплоить можно только проверенную версию;
2. в интерфейсе SourceCraft запустить деплой, выбрав нужное окружение, workflow
   и релиз/коммит;
3. при необходимости задать входной параметр `IMAGE_TAG` (тег релиза
   `vX.Y.Z` или тег коммита `sha-<short-sha>`); если параметр пуст,
   используется `sha-<short-sha>` развёртываемого коммита;
4. проверить запись в истории деплоев и результат запуска.

Логика вынесена в `scripts/deploy-production.sh` (CI-сторона) и
`scripts/deploy-remote.sh` (сервер). Задание `deploy`:

1. устанавливает `openssh-client` и `curl`;
2. проверяет, что `IMAGE_TAG` состоит только из символов тега Docker, и
   записывает приватный ключ во временный файл с правами `600`, удаляя его по
   завершении; значения секретов не печатаются;
3. подключается с `StrictHostKeyChecking=no` и
   `UserKnownHostsFile=/dev/null` (проверка ключа сервера отключена, поэтому
   `SSH_KNOWN_HOSTS` не нужен);
4. готовит каталог развёртывания: создаёт `/opt/confidentscan` (Reader:
   `/opt/ocr-reader`), доставляет туда compose-файл из репозитория при первом
   деплое и создаёт/обновляет `.env` с выбранным `IMAGE_TAG`;
5. сам обеспечивает доступ к реестру: определяет хост реестра из
   развёртываемого образа (`IMAGE_NAME` из окружения, иначе — из
   `docker compose config`, который учитывает `.env` и значение по умолчанию
   в compose-файле), выполняет `docker login` под короткоживущим IAM-токеном
   сервисного аккаунта ВМ и подтверждает доступ пробным `docker pull`
   целевого тега; при неудаче деплой останавливается **до** переключения тега;
6. на сервере под `flock` (файл `.deploy.lock` в каталоге деплоя) выполняет
   `docker compose pull` и `docker compose up -d --remove-orphans`, обновляя
   `IMAGE_TAG` в `.env`; блокировка исключает одновременный запуск двух
   деплоев;
7. проверяет `http://127.0.0.1:<port>/healthz` с повторами и статус контейнера
   `healthy` (из `HEALTHCHECK` в compose-файле);
8. запускает пост-деплойную проверку `scripts/smoke-check.sh` через публичный
   HTTPS-адрес `APP_URL`; в лог пишутся код ответа, время ответа и версия
   образа.

### 6.3. Окружения и секреты

Окружения создаются заранее в настройках репозитория (Automations → CI/CD →
Environments). Список участников окружения ограничивает, кто может запускать
деплой; ручное подтверждение не используется — после запуска деплоя задание
`deploy` сразу обращается к серверу.

Секреты окружения `production`:

| Секрет                             | Назначение                                                   |
| ---------------------------------- | ------------------------------------------------------------ |
| `SSH_HOST`, `SSH_PORT`, `SSH_USER` | Подключение к VDS                                            |
| `SSH_PRIVATE_KEY`                  | Приватный SSH-ключ (на сервере — только публичная часть)     |
| `APP_URL`                          | Публичный HTTPS-адрес приложения для пост-деплойной проверки |

Окружение `confidentscan-production` использует **те же имена** секретов, но со
своими значениями для Reader; `APP_URL` — публичный HTTPS-адрес Reader.
Секрет `SSH_KNOWN_HOSTS` не требуется. Каталог развёртывания зафиксирован
значениями `DEPLOY_PATH=/opt/confidentscan` и `/opt/ocr-reader` (не секреты) и
задан в `env` кубика; если каталога ещё нет, он создаётся при деплое.

### 6.4. Развёртывание сборки из ветки

Чтобы раскатать сборку из ветки, которую ещё не публиковали как релиз,
используются ручные workflow `deploy-branch` (Medical Parser) и
`deploy-ocr-reader-branch` (Reader):

```bash
src run trigger deploy-branch BRANCH=<name>
src run trigger deploy-ocr-reader-branch BRANCH=<name>
```

Обязательный входной параметр `BRANCH` задаёт ветку. Workflow разворачивает
ветку в рабочем каталоге (теги вычисляются из доверенной копии
`scripts/branch-deploy.sh` до переключения каталога), прогоняет проверки
качества на коде ветки, собирает образ с теми же моделями и проверкой
содержимого, что и релиз, и публикует его под двумя детерминированными
тегами:

- `branch-<name>` — привязка к ветке (`/` кодируется как `_-`, уже
  существующий `_` — как `__`, поэтому разные ветки не дают одинаковый тег);
- `sha-<short>` — неизменяемый тег коммита.

Релизный тег `v*` при этом не используется. На VDS доставляется неизменяемый
тег `sha-<short>` тем же путём, что и `deploy-production`. Reader-вариант
собирает ветку **явным** `--target confidentscan-production`: ветка, в которой
этого target нет, останавливается с ошибкой сборки и никогда не собирает
Medical Parser по умолчанию.

## 7. Откат

Откат нужен, когда новая версия уже развёрнута, но оказалась нерабочей.
Источник истины — история деплоев SourceCraft: по каждой записи видно
окружение, развёрнутый релиз/коммит, запуск CI/CD, инициатора и результат.

Доступны два способа, оба завершаются тем же smoke-check `/healthz`, что и
обычный деплой:

1. **Повторный деплой из истории деплоев** (основной способ): найти последнюю
   успешную запись перед неудачной и запустить деплой того же релиза/коммита;
2. **Workflow отката**: `rollback-production` (Medical Parser) или
   `rollback-confidentscan-production` (Reader) запускается вручную в
   соответствующем окружении и требует обязательный входной параметр
   `IMAGE_TAG` — тег предыдущей рабочей версии (`vX.Y.Z` или
   `sha-<short-sha>`).

```bash
src run trigger rollback-production IMAGE_TAG=<tag>
src run trigger rollback-confidentscan-production IMAGE_TAG=<tag>
```

Задание отката выполняет на VDS `docker compose pull`/`up` с указанным тегом
(режим `restore`, который не перезаписывает записанный якорь отката) и
проверку `scripts/smoke-check.sh`. Пошаговый сценарий:

1. определить в истории деплоев последнюю успешную версию и её `IMAGE_TAG`;
2. запустить откат: повторный деплой этой версии из истории деплоев либо
   workflow отката с этим `IMAGE_TAG`;
3. дождаться завершения задания: успешным считается только запуск, прошедший
   smoke-check; в логе печатаются код ответа, время ответа и версия образа;
4. проверить вручную:

   ```bash
   curl -fsS "$APP_URL/healthz"   # HTTP 200
   curl -fsS "$APP_URL/"          # HTTP 200 и HTML-оболочка приложения
   ```

5. убедиться, что `.env` в каталоге деплоя содержит восстановленный
   `IMAGE_TAG`, а `docker compose ps` показывает контейнер `healthy`.

При аварийном откате с сервера напрямую действуют так же, как при ручном
развёртывании: выставить нужный `IMAGE_TAG` в `.env`, выполнить `docker
compose pull && docker compose up -d --remove-orphans` и проверить
`/healthz`.

### 7.1. Автоматический откат при неуспешном деплое

Перед развёртыванием задание запоминает предыдущий `IMAGE_TAG`. Если `docker
compose up` или health check завершаются неудачей, оно возвращает предыдущий
тег и поднимает прежнюю версию. Если внешняя проверка
`scripts/smoke-check.sh` завершается неудачей, деплой также возвращает
предыдущий тег (`sh scripts/deploy-production.sh rollback`) и завершается
ненулевым кодом, поэтому неудачный релиз не выглядит успешным. Деплой идёт по
неизменяемому тегу `sha-<short>`, поэтому повторный деплой той же ветки не
перезаписывает предыдущий образ и откат не превращается в повторный запуск
той же сломанной версии.

## 8. Очистка образов

Локальные образы на VDS очищаются по расписанию отдельно для каждого stack:

| Workflow                   | Расписание (cron) | Окружение                  |
| -------------------------- | ----------------- | -------------------------- |
| `image-cleanup`            | `0 4 * * 0`       | `production`               |
| `image-cleanup-ocr-reader` | `30 4 * * 0`      | `confidentscan-production` |

Workflow вызывают `scripts/prune-production.sh`, который выполняет на VDS
`scripts/prune-images.sh`. Окно хранения задаётся входным параметром
`RETENTION_DAYS` (по умолчанию `30`), пробный прогон без удаления —
параметром `DRY_RUN` (для ручного запуска скрипта на хосте —
`PRUNE_DRY_RUN=1`). Скрипт удаляет только образы старше окна и **никогда** не
трогает текущий тег, записанный якорь отката (`.deploy.previous`) и `latest`,
поэтому откат всегда остаётся возможным; образ, удерживаемый контейнером,
пропускается, а очистка остальных продолжается. Reader-очистка работает
только с репозиторием Reader и каталогом `/opt/ocr-reader`: если каталог ещё
не создан, очистка пропускается. Медицинская очистка и её расписание при
этом не изменяются.

## 9. Проверка доступности после деплоя

Успешный `docker compose up` не означает, что приложение работает. Пост-
деплойная проверка `scripts/smoke-check.sh` через публичный HTTPS-адрес
`APP_URL` проверяет:

- HTTP 200 от `/healthz` (nginx отдаёт его с `Cache-Control: no-store`);
- HTTP 200 от `/` и наличие HTML-оболочки нужного приложения: для Medical
  Parser — `<title>OCR Web Application</title>`, для Reader — стабильный
  маркер идентичности `<meta name="app-identity" content="ocr-reader" />`
  (SEO-`<title>` Reader не входит в контракт идентичности и не проверяется);
- доступность обязательных OCR-ресурсов (включая PaddleOCR-ассеты).

Если `/` отдаёт оболочку, но ожидаемая идентичность отсутствует, проверка
называет причину: чужое приложение (misdirected vhost/`APP_URL`) или устаревший
образ Reader, собранный до появления маркера `app-identity`. Legacy-заголовок
`<title>OCR Reader</title>` принимается только в smoke-проверке ручного отката
(`SMOKE_READER_ALLOW_LEGACY_TITLE=1`), а не при обычном деплое.

Перед переключением тега `scripts/deploy-remote.sh` дополнительно проверяет
идентичность уже полученного образа (`app-identity` для Reader, заголовок для
Medical Parser): образ, не соответствующий выбранному приложению, отклоняется
до запуска, поэтому неверный или устаревший образ под ожидаемым тегом не
приводит к пост-деплойному сбою и откату на тот же тег.

Для Reader профиль дополнительно проверяет его собственный HTTP-контракт:
HTTP 200 от `robots.txt` и `sitemap.xml` и настоящий HTTP 404 на неизвестном
пути (Reader не подменяет неизвестные маршруты и отсутствующие ресурсы
оболочкой `index.html`).

Статус контейнера `healthy` (из `HEALTHCHECK` в compose-файле) проверяет не
`smoke-check.sh`, а серверная часть деплоя `scripts/deploy-remote.sh` во время
развёртывания (см. §6.2, п.7); при неуспехе выполняется автоматический откат.

Профиль проверки выбирается переменной `DEPLOY_APP=medical|reader`. В лог
запуска пишутся код ответа, время ответа и версия образа.

### 9.1. Функциональный smoke-test

HTTP-проверок недостаточно: они не доказывают, что JavaScript действительно
запускается, модель инициализируется и пользователь получает результат.
Поэтому обычные деплои (`deploy-production`, `deploy-branch`,
`deploy-confidentscan-production`, `deploy-ocr-reader-branch`) после HTTP-проверки
запускают функциональный браузерный smoke-test `scripts/ocr-smoke/run.mjs`
(`SMOKE_FUNCTIONAL=1`). Ручные откаты остаются HTTP-проверкой, чтобы вернуть
старый образ без метаданных сборки.

Runner запускает реальный headless Chromium через `playwright-core` и проходит
реальный путь пользователя; ничего не подменяется. В обоих профилях выбирается
PaddleOCR с предобработкой. Reader загружает изображение, ждёт движок и
распознавание и проверяет, что обработка завершилась без ошибок, а секция
результата отрисована с полем распознанного текста и списком файлов; сам
распознанный текст не проверяется. Medical Parser загружает изображение, ждёт
обработку, скачивает настоящий XLSX через `export-download` и проверяет
структуру книги: четыре заголовка в порядке `ФИО`, `История болезни`,
`Количество дней в стационаре`, `Вид фибрилляции предсердий` и ровно одну
строку данных. Содержимое ячеек не сверяется с эталоном: пустой или
низкокачественный, но структурно корректный результат считается успехом.
Изображение — `scripts/ocr-smoke/fixture.png`; реальные документы не
используются.

Дополнительно проверяется идентичность сборки: корневой элемент отдаёт
`data-app-version`/`data-app-commit` (из `VITE_APP_VERSION`/`VITE_APP_COMMIT`).
Тег `sha-<short-sha>` требует равенства commit, тег `vX.Y.Z` — равенства версии;
отсутствие, значение по умолчанию или несовпадение — ошибка. Ожидаемый тег
берётся из окружения (`IMAGE_TAG`, иначе `sha-<SOURCECRAFT_COMMIT_SHORT_SHA>`),
а не из страницы; для деплоя ветки — опубликованный `BRANCH_SHA_TAG`.

Окружение фиксировано: образ `mcr.microsoft.com/playwright:v1.65.2-noble` с
браузером Playwright 1.65.2. До деплоя отдельный preflight-куб в том же образе
запускает `scripts/ocr-smoke/preflight.mjs`; при неуспехе деплой не выполняется.
После деплоя ошибка подготовки окружения и ошибка теста попадают в одну ветку
отказа: вызывается `scripts/deploy-production.sh rollback` с исходными
`DEPLOY_APP`, `DEPLOY_PATH` и тегом, а куб завершается ненулевым кодом даже при
успешном откате (без `retry`).

Локальный запуск (нужны зависимости и браузер):

```bash
npm ci
npx playwright-core install --with-deps chromium
node scripts/ocr-smoke/preflight.mjs
APP_URL=https://ocr.example.com DEPLOY_APP=medical IMAGE_TAG=v1.2.3 \
  node scripts/ocr-smoke/run.mjs
```

Коды завершения: `0` — успех, `1` — ошибка smoke-test, `2` — некорректная
конфигурация. Общий таймаут браузерного этапа — 8 минут с отдельными
ограничениями ожидания страницы, движка, обработки и скачивания;
продолжительность HTTP-повторов ограничена (`SMOKE_RETRIES=4`,
`SMOKE_RETRY_DELAY=4`, `SMOKE_TIMEOUT=8`). На каждом пути выхода браузер и
контекст закрываются, а временный XLSX удаляется. Изображение, распознанный
текст, workbook, скриншоты и секреты в лог и артефакты не попадают:
логируются только профиль, идентичность, этап, длительность и причина ошибки.

Проверка обоих stack на VDS:

```bash
# состояние контейнеров
docker compose -f /opt/confidentscan/compose.yaml ps
docker compose -f /opt/ocr-reader/compose.yaml ps

# loopback обоих приложений
curl -fsS http://127.0.0.1:8080/healthz
curl -fsS http://127.0.0.1:8081/healthz

# публичный HTTPS обоих приложений
curl -fsS "$MEDICAL_APP_URL/healthz"
curl -fsS "$READER_APP_URL/healthz"
```

## 10. Конфиденциальность и гигиена секретов

- Контейнер на VDS — только сервер статических файлов: он не должен получать
  фотографии пользователя и результаты распознавания. Проверка: в DevTools
  браузера отсутствуют запросы с изображениями/текстом на сервер, а серверные
  логи не содержат пользовательских данных. Отсутствие передачи документов не
  означает отсутствия запросов за ресурсами приложения: браузер сам загружает
  с того же origin worker Tesseract.js, WASM-ядро, языковые модели и
  PaddleOCR-ассеты (см. `docs/ocr-assets.md`).
- OCR-модели, Tesseract.js, WASM, OCR Worker и языковые данные поставляются
  вместе с приложением или его локальными статическими ресурсами; обращения к
  внешним CDN запрещены и проверяются по production-сборке.
- Секреты не попадают в репозиторий, артефакты и логи; для CI/CD используются
  отдельные учётные записи с минимальными правами; значения секретов не
  печатаются скриптами.
- Медицинские данные и защищённые диагностические артефакты не коммитятся и не
  попадают в образы и публичные CI-артефакты. Исходные изображения и эталонный
  Excel исключены в `.gitignore` и `.dockerignore`; `provision-report/`
  содержит только пути и права каталогов тестовых данных, без их содержимого.

## 11. Справочник

### 11.1. Рабочие процессы

| Workflow                            | Запуск                         | Назначение                                     |
| ----------------------------------- | ------------------------------ | ---------------------------------------------- |
| `ci`                                | PR в `master`, push в `master` | Проверки качества и две независимые OCI-сборки |
| `release`                           | push тега `vX.Y.Z`             | Публикация образа Medical Parser               |
| `release-ocr-reader`                | push тега `ocr-reader-vX.Y.Z`  | Публикация образа OCR Reader                   |
| `deploy-production`                 | только механизм деплоя         | Доставка тега Medical Parser                   |
| `deploy-confidentscan-production`   | только механизм деплоя         | Доставка тега Reader                           |
| `deploy-branch`                     | вручную (`BRANCH`)             | Сборка ветки и доставка её `sha-<short>`       |
| `deploy-ocr-reader-branch`          | вручную (`BRANCH`)             | То же для Reader                               |
| `rollback-production`               | вручную (`IMAGE_TAG`)          | Откат Medical Parser                           |
| `rollback-confidentscan-production` | вручную (`IMAGE_TAG`)          | Откат Reader                                   |
| `provision-vds`                     | вручную                        | Идемпотентный провижининг VDS (Medical Parser) |
| `provision-ocr-reader-vds`          | вручную                        | Идемпотентный провижининг VDS для Reader       |
| `image-cleanup`                     | по расписанию                  | Очистка локальных образов Medical Parser       |
| `image-cleanup-ocr-reader`          | по расписанию                  | Очистка локальных образов Reader               |

### 11.2. Переменные и скрипты

- `REGISTRY_ID` — идентификатор Container Registry (часть пути после хоста
  `cr.yandex/`); единственная точка правки при смене реестра. Из него
  выводятся имена образов `IMAGE_NAME` (Medical Parser) и
  `OCR_READER_IMAGE_NAME` (Reader) в глобальном `env` `.sourcecraft/ci.yaml`,
  значения по умолчанию в `compose.yaml`, `compose.ocr-reader.yaml` и
  образцах `.env`.
- `IMAGE_TAG` — конкретная версия образа (`vX.Y.Z` или `sha-<short-sha>`);
  `latest` для деплоя не используется.
- `DEPLOY_APP` — профиль деплоя, очистки и smoke-check (`medical` по
  умолчанию, либо `reader`).
- `DEPLOY_PATH` — каталог деплоя (`/opt/confidentscan` или `/opt/ocr-reader`).
- Скрипты: `scripts/deploy-production.sh` (CI-сторона деплоя/отката),
  `scripts/deploy-remote.sh` (серверная часть), `scripts/smoke-check.sh`
  (проверка доступности), `scripts/prune-production.sh` и
  `scripts/prune-images.sh` (очистка), `scripts/verify-ocr-image.sh`
  (проверка содержимого образа), `infra/provision/provision.sh` и
  `infra/provision/remote-provision.sh` (провижининг).
