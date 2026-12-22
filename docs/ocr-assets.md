# OCR-ресурсы (Tesseract.js и PaddleOCR)

Приложение выполняет распознавание полностью на стороне браузера и не должно
обращаться к облачным OCR-API и внешним CDN. Поэтому worker-скрипт Tesseract.js,
WASM-ядро и языковые модели `rus`/`eng`, а также модели и WASM PaddleOCR
раздаются с того же origin, что и приложение.

Отсутствие передачи документов на сервер не означает отсутствия запросов за
ресурсами приложения: браузер сам загружает worker, WASM-ядро, языковые модели
и PaddleOCR-ассеты с того же origin. Контейнер на VDS остаётся сервером
статики — он не получает изображения и результаты распознавания, но штатно
отдаёт эти ресурсы по запросу клиента.

Обе SPA (Medical Parser и OCR Reader) используют общий набор ресурсов из
зафиксированных npm-пакетов, но собирают его в собственный каталог `public/`
своего workspace, поэтому синхронизация одного приложения никогда не трогает
соседнее.

## Зафиксированные версии

| Компонент           | Версия | Источник (npm)           |
| ------------------- | ------ | ------------------------ |
| `tesseract.js`      | 7.0.0  | runtime-зависимость      |
| `tesseract.js-core` | 7.0.0  | build-зависимость (WASM) |
| модель `rus`        | 1.0.0  | `@tesseract.js-data/rus` |
| модель `eng`        | 1.0.0  | `@tesseract.js-data/eng` |

Все версии зафиксированы без диапазонов (`^`) в `package.json` и
`package-lock.json`. Связка `tesseract.js` и `tesseract.js-core` должна
совпадать по мажорной версии: ядро подбирается под версию `tesseract.js`.

Языковые модели — это LSTM-only модели `4.0.0_best_int`: Tesseract.js по
умолчанию работает в режиме `LSTM_ONLY`, а целочисленные модели заметно меньше
полных при той же точности на печатных медицинских документах.

## Локальная раскладка

Ресурсы не хранятся в репозитории (это большие бинарные файлы), а собираются из
зафиксированных npm-пакетов скриптом `scripts/sync-ocr-assets.mjs` в каталог
`public/` выбранного приложения. Приложение задаётся явно флагом
`--app medical-parser|ocr-reader`; у каждого свой каталог, поэтому синхронизация
одного приложения не трогает соседнее:

```text
apps/medical-parser/public/          apps/ocr-reader/public/
├── tessdata/
│   ├── rus.traineddata.gz
│   └── eng.traineddata.gz
└── tesseract/
    ├── worker.min.js
    └── core/
        ├── tesseract-core.wasm.js
        ├── tesseract-core-simd.wasm.js
        ├── tesseract-core-relaxedsimd.wasm.js
        ├── tesseract-core-lstm.wasm.js
        ├── tesseract-core-simd-lstm.wasm.js
        └── tesseract-core-relaxedsimd-lstm.wasm.js
```

Оба приложения получают одинаковый набор Tesseract.js-ресурсов; в каждом
каталоге также лежат PaddleOCR-ассеты (`paddleocr/`, см. ниже), если они
подготовлены. Структура `tessdata/` и `tesseract/` у обоих приложений
одинакова.

`vite build` копирует содержимое `public/` приложения в его собственный
каталог сборки: медицинского — в корневой `dist/`, Reader — в
`apps/ocr-reader/dist/`. Поэтому все ресурсы попадают в production-сборку и в
Docker-образ соответствующего приложения.

Скрипт запускается автоматически перед `dev` и `build` каждого приложения
(хуки `predev`/`prebuild`), а вручную — командой:

```bash
npm run sync:ocr                                  # Medical Parser (корневая команда)
npm run sync:ocr --workspace @confidentscan/ocr-reader    # OCR Reader
```

Повторный запуск идемпотентен: файлы, размер которых совпадает с источником,
не копируются заново. Каталоги `public/tessdata/`, `public/tesseract/` и
`public/paddleocr/` обоих приложений, а также `models/paddleocr/` перечислены
в `.gitignore`.

Опубликованный worker-скрипт содержит jsDelivr-URL как запасные значения по
умолчанию. Так как движку всегда передаются явные `workerPath`/`langPath`/
`corePath`, эти значения не используются, но скрипт синхронизации всё равно
переписывает их на локальные пути (`/tesseract/core/`, `/tessdata/`). Поэтому в
production-сборке не остаётся ни одной ссылки на внешний CDN; это же проверяет
сборка Docker-образа.

## Переопределение путей

Раскладку репозитория для `scripts/sync-ocr-assets.mjs` и
`scripts/verify-ocr-assets.mjs` определяет общий модуль
`scripts/repository-paths.mjs`. Он вычисляет пути относительно собственного
расположения, а не текущего рабочего каталога, поэтому оба скрипта работают
одинаково из любого каталога. Приложение выбирается явно флагом
`--app medical-parser|ocr-reader`; без флага сохраняются прежние медицинские
значения по умолчанию. Каждому target соответствует фиксированный набор
каталогов:

| Target           | `sourceDir`               | `publicDir`                  | `buildOutputDir`       |
| ---------------- | ------------------------- | ---------------------------- | ---------------------- |
| `medical-parser` | `apps/medical-parser/src` | `apps/medical-parser/public` | `dist`                 |
| `ocr-reader`     | `apps/ocr-reader/src`     | `apps/ocr-reader/public`     | `apps/ocr-reader/dist` |

Общими для обоих приложений остаются `models/` и `node_modules/`, поэтому
подготовленная копия `models/paddleocr/` используется без повторного
скачивания моделей. Неподдерживаемый target, конфликт значений `--app` и явно
несуществующий каталог проверки завершаются ошибкой, а не переходом к соседнему
приложению.

Каждый каталог можно переопределить явно через переменную окружения:

| Переменная                    | Каталог                                                                             |
| ----------------------------- | ----------------------------------------------------------------------------------- |
| `OCR_ASSETS_SOURCE_DIR`       | исходники                                                                           |
| `OCR_ASSETS_PUBLIC_DIR`       | публичные ресурсы                                                                   |
| `OCR_ASSETS_MODELS_DIR`       | подготовленные модели                                                               |
| `OCR_ASSETS_NODE_MODULES_DIR` | установленные пакеты                                                                |
| `OCR_ASSETS_BUILD_DIR`        | результат сборки                                                                    |
| `OCR_ASSETS_PADDLEOCR_DIR`    | подготовленные ресурсы PaddleOCR (по умолчанию `<OCR_ASSETS_MODELS_DIR>/paddleocr`) |
| `OCR_ASSETS_REPOSITORY_ROOT`  | корень репозитория                                                                  |

Относительное значение разрешается относительно корня репозитория, а не
текущего каталога. `OCR_ASSETS_VERIFY_DIR` продолжает работать как прежнее имя
для каталога результата сборки. Резервный поиск по альтернативным каталогам не
выполняется: если обязательный ресурс отсутствует, скрипт завершается ошибкой.

## Режимы: локальная разработка и production-сборка

Ресурсы готовятся перед запуском `dev` и `build` каждого приложения
автоматически (хуки `predev`/`prebuild`), поэтому отдельно вызывать
синхронизацию нужно только для проверки или в скриптах:

- **Локальная разработка.** Medical Parser — `npm run dev` из корня (или
  `npm run dev --workspace @confidentscan/medical-parser`); OCR Reader —
  `npm run dev --workspace @confidentscan/ocr-reader`. Оба dev-сервера перед запуском
  выполняют `sync:ocr` для своего приложения. В обычном локальном запуске
  PaddleOCR-ассеты остаются необязательными и пропускаются, если их нет.
- **Production-сборка.** Medical Parser — `npm run build` из корня (собирает в
  корневой `dist/`); OCR Reader — `npm run build --workspace @confidentscan/ocr-reader`
  (собирает в `apps/ocr-reader/dist/`). Проверка ресурсов в собранном bundle —
  `npm run verify:ocr-assets` (Medical Parser) и
  `npm run verify:ocr-assets --workspace @confidentscan/ocr-reader` (Reader). Каждая
  workspace-сборка сначала прогоняет `typecheck`, затем `vite build`.
- **Предпросмотр.** `npm run preview` (Medical Parser) или
  `npm run preview --workspace @confidentscan/ocr-reader` (Reader).

Локальная сборка без PaddleOCR-ассетов не является production-ready: оба
официальных production-образа собираются в строгом режиме
(`OCR_ASSETS_REQUIRE_PADDLEOCR=1`), в котором отсутствие любого Tesseract- или
PaddleOCR-ассета останавливает сборку. Поэтому неполный локальный `dist/` не
считается готовым к поставке.

## Локальные пути

Пути `workerPath`, `langPath` и `corePath` для инициализации движка формирует
`packages/ocr-core/src/tesseractAssets.ts` (`createTesseractAssetPaths`).
Функция учитывает `base` сборки Vite (`import.meta.env.BASE_URL`), поэтому
приложение корректно работает и при развёртывании в подпапке. Все пути
остаются на origin приложения — обращения к CDN отсутствуют.

Движок инициализируется с `workerBlobURL: false`
(`packages/ocr-core/src/TesseractEngine.ts`). По умолчанию Tesseract.js
создаёт worker из `blob:`-URL, скрипт которого вызывает
`importScripts(<workerPath>)`. `blob:`-URL не может служить базой для
разрешения URL без origin, поэтому браузер отбрасывает
`importScripts('/tesseract/worker.min.js')` как некорректный URL и
распознавание не запускается. Загрузка скрипта напрямую из `workerPath`
оставляет worker на реальном HTTP(S)-базисе, и его собственный
`importScripts` WASM-ядра разрешается корректно.

## Кэширование

- Cache Storage: `packages/ocr-core/src/ocrAssetCache.ts` скачивает модели и
  WASM в именованный кэш и переиспользует их при последующих запусках. Имя кэша
  выводится из зафиксированной версии ядра —
  `confidentscan-ocr-assets-v${TESSERACT_CORE_VERSION}` (для текущей версии
  `confidentscan-ocr-assets-v7.0.0`) — поэтому обновление ядра автоматически
  переключает приложение на новый пустой кэш, и инвалидацию нельзя забыть.
- Nginx: языковые модели (`*.traineddata.gz`) и каталог `/tesseract/` отдаются
  с заголовком `Cache-Control: public, max-age=2592000`. Модели уже сжаты, и
  nginx их не пережимает повторно.

## Обновление моделей и ядра

1. Обновить версии `tesseract.js`, `tesseract.js-core` и
   `@tesseract.js-data/*` в `package.json` (без диапазонов) и выполнить
   `npm install`, чтобы обновить `package-lock.json`.
2. Убедиться, что мажорные версии `tesseract.js` и `tesseract.js-core`
   совпадают.
3. Обновить константы `TESSERACT_JS_VERSION`/`TESSERACT_CORE_VERSION` и, при
   необходимости, список `TESSERACT_CORE_FILES` в
   `packages/ocr-core/src/tesseractAssets.ts`.
4. Выполнить синхронизацию для каждого приложения и проверить содержимое его
   каталогов `public/tessdata/` и `public/tesseract/core/`:
   `npm run sync:ocr` (Medical Parser) и
   `npm run sync:ocr --workspace @confidentscan/ocr-reader` (OCR Reader).
5. Прогнать проверки качества: `npm run typecheck`, `npm run lint`, `npm test`,
   `npm run build`, затем убедиться, что в `dist/` присутствуют OCR-ресурсы, а
   в DevTools нет сетевых запросов к внешним CDN. Для Reader — собрать
   `npm run build --workspace @confidentscan/ocr-reader` и проверить
   `apps/ocr-reader/dist/`.
6. Очистить старые кэши на уже открытых у пользователей клиентах, чтобы не
   оставались устаревшие байты HTTP-кэша по неизменяемым путям
   (`/tessdata/*.traineddata.gz`, `/tesseract/**`):
   - в приложении вызвать `clearOCRAssetCache()` (Cache Storage) при
     необходимости;
   - при развёртывании, если оператору нужно ускорить инвалидацию, отдать
     статические пути с `Cache-Control: no-cache` или очистить кэш на прокси
     перед выкладкой новой версии.

Имя кэша Cache Storage поднимать вручную не нужно: `OCR_ASSET_CACHE_NAME`
выводится из `TESSERACT_CORE_VERSION`. Если требуется принудительная
инвалидация без смены версии, можно явно вызвать `clearOCRAssetCache()`.

## Ассеты движка PaddleOCR (ONNX)

PaddleOCR (PP-OCR на ONNX Runtime Web) — движок, которым Medical Parser
распознаёт всегда, а OCR Reader использует по умолчанию. Его ассеты лежат в
`public/paddleocr/` каждого приложения (`apps/medical-parser/public/paddleocr/`
и `apps/ocr-reader/public/paddleocr/`): модели детекции и распознавания
PaddleOCR в формате ONNX, словарь символов и WASM-бинарники ONNX Runtime Web.
В обычном локальном запуске `sync:ocr` пропускает их, если они не подготовлены;
в production-образах обоих приложений они обязательны (см. ниже).

Ассеты собираются воспроизводимо: `scripts/paddleocr-to-onnx/convert.py`
(`npm run convert:paddleocr`) скачивает зафиксированные модели, проверяет их
SHA-256 и конвертирует в ONNX, а `npm run sync:ocr` копирует результат в
каталог `paddleocr/` выбранного приложения. Если моделей нет, скрипт
синхронизации просто пропускает их и сборка продолжает работать; прототип при
этом сообщает о недостающих ассетах типизированной ошибкой, не обращаясь в
сеть. Шаг `npm run verify:ocr-assets` проверяет, что собранный бандл содержит
все обязательные ассеты; при `OCR_ASSETS_REQUIRE_PADDLEOCR=1` отсутствие
моделей или WASM-рантайма PaddleOCR делает проверку неуспешной. Для
production-образа модели готовит CI до `docker build`: кубик `paddleocr-models` запускает
`npm run convert:paddleocr` (с проверкой SHA-256 зафиксированных источников) и
кладёт результат в `models/paddleocr/` в контексте сборки. Образ собирается с
`--build-arg OCR_ASSETS_REQUIRE_PADDLEOCR=1` (это же значение стоит по
умолчанию в `Dockerfile`), поэтому отсутствие любого ассета останавливает
сборку, а не проходит незаметно. После сборки `scripts/verify-ocr-image.sh`
проверяет, что обязательные файлы реально попали внутрь образа, и только затем
`release` публикует его. Полное описание моделей, совместимости с
ONNX Runtime Web и ограничений — в `docs/paddleocr-onnx.md`.

## Два независимых production-образа

Единый корневой build context собирает два самостоятельных Nginx-образа: Medical
Parser и OCR Reader. Оба образа содержат собственный `dist/` и оба OCR-движка
(Tesseract.js и PaddleOCR), но не содержат Node.js, исходников, тестов,
соседнего приложения или диагностических артефактов.

Один корневой lockfile и pinned digests базовых образов сохраняются. Общий
dependency/source stage копирует корневые и все workspace manifests (включая
`apps/ocr-reader/package.json`) до `npm ci`, а затем разветвляется на две
независимые ветки сборки:

| Target                     | Workspace build                                       | Проверяемый dist        | Финальный образ                                |
| -------------------------- | ----------------------------------------------------- | ----------------------- | ---------------------------------------------- |
| `production`               | `npm run build` (Medical Parser)                      | корневой `dist/`        | `production` (последний stage, legacy default) |
| `confidentscan-production` | `npm run build --workspace @confidentscan/ocr-reader` | `apps/ocr-reader/dist/` | `confidentscan-production`                     |

Каждая ветка запускает собственную workspace-сборку, проверку своего `dist/`
(`npm run verify:ocr-assets`) и CDN-аудит, и не зависит от сборки соседней
ветки. `production` объявлен последним, поэтому `docker build .` без `--target`
по-прежнему собирает Medical Parser. В Reader image копируется только
`apps/ocr-reader/dist/`, в Medical image — только `/app/dist/`. Оба образа
сохраняют `EXPOSE 80`, `/healthz`, `HEALTHCHECK` и неизменный медицинский
runtime-контракт. Каждый образ использует собственный Nginx-конфиг: Medical
Parser — `nginx.conf` с SPA-fallback на `index.html`, Reader —
`nginx.ocr-reader.conf`, который не подменяет неизвестные маршруты и
отсутствующие ресурсы оболочкой, а возвращает настоящий HTTP 404, и раздаёт
`robots.txt` и `sitemap.xml` с корректными MIME. Флаг
`OCR_ASSETS_REQUIRE_PADDLEOCR` по умолчанию равен `1`: без ассетов Tesseract и
PaddleOCR production-сборка не проходит.

Подготовка моделей и строгая сборка обоих образов (нужен Docker; для
статического review сборка не требуется):

```bash
npm run convert:paddleocr
docker build --target production -t confidentscan-medical-parser:local .
docker build --target confidentscan-production -t confidentscan-ocr-reader:local .
sh scripts/verify-ocr-image.sh confidentscan-medical-parser:local
OCR_IMAGE_APP=ocr-reader sh scripts/verify-ocr-image.sh confidentscan-ocr-reader:local
```

`scripts/verify-ocr-image.sh <image> [document-root]` сохраняет прежнюю
семантику для medical pipeline и по умолчанию проверяет Medical Parser.
Приложение выбирается переменной `OCR_IMAGE_APP=medical-parser|ocr-reader`
(неподдерживаемое значение — ошибка). Проверка подтверждает непустой
`index.html` и его identity (`<title>OCR Web Application</title>` для Medical
Parser, `<title>OCR Reader</title>` для Reader), обязательный набор OCR-файлов
и Tesseract WASM core. Диагностические страницы (`recognition-probe.html` и
`detector-probe.html`) — инструментальные точки входа, которые обслуживаются
loopback-сервером сценариев, поэтому ни один production-образ их не содержит:
проверка отклоняет образ, в котором найдена такая страница, как и любой чужой
HTML entrypoint в Reader. Поэтому образ соседнего приложения отклоняется, даже
если модели OCR валидны. Перечень обязательных файлов задан POSIX shell
списком и автоматически сверяется тестом с общим манифестом
`scripts/ocr-asset-manifest.mjs`.

Локальная проверка упаковки (static delivery) допустима запуском образов на
loopback-портах без VDS и без OCR: проверяются `/healthz`, identity
`index.html`, отдача существующих OCR-ресурсов с корректными MIME, а для Reader
— SEO-файлы и настоящий 404 на неизвестном пути:

```bash
docker run --rm -p 8080:80 confidentscan-medical-parser:local
docker run --rm -p 8081:80 confidentscan-ocr-reader:local
curl -fsS http://127.0.0.1:8080/healthz
curl -fsS -o /dev/null -w '%{content_type}\n' http://127.0.0.1:8081/paddleocr/runtime/ort-wasm-simd-threaded.jsep.wasm
curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8081/robots.txt
curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8081/does-not-exist
```
