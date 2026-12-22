# ConfidentScan

Монорепозиторий клиентских web-приложений для локального распознавания текста
на изображениях. Распознавание и вся обработка выполняются в браузере
пользователя: backend отсутствует, изображения, распознанный текст и
извлечённые данные не отправляются на сервер и во внешние сервисы. OCR-ресурсы
(worker, WASM-ядро, языковые модели) раздаются с того же origin, что и
приложение, без обращений к внешним CDN.

## Два приложения

Репозиторий содержит два независимых приложения на общем OCR-ядре
`@confidentscan/ocr-core`:

- **Medical Parser** (`@confidentscan/medical-parser`) — пакетное извлечение
  структурированных данных из фотографий медицинских выписок (выписных
  эпикризов). Пользователь загружает пачку изображений, запускает распознавание
  и скачивает единый Excel-файл с одной строкой на документ и четырьмя полями:
  ФИО, история болезни, количество дней в стационаре, вид фибрилляции
  предсердий. Подробно — `docs/medical-parser.md`.
- **OCR Reader** (`@confidentscan/ocr-reader`) — нейтральное распознавание текста без
  предметной области: пользователь загружает пачку изображений и получает
  отдельный результат по каждому файлу, который можно выбрать и скопировать
  по отдельности, а также может скачать единый XLSX-файл со всеми
  результатами. Подробно — `docs/ocr-reader.md`.

Различия: Medical Parser извлекает структурированные медицинские поля
(анализ структуры выписок, извлечение четырёх полей, медицинский профиль
предобработки, экспорт Excel с одной строкой на документ), а OCR Reader
распознаёт универсальный текст без предметной области и позволяет работать с
отдельными результатами и экспортировать их пакетно (имя файла и распознанный
текст). Оба приложения используют общие пакеты `@confidentscan/ocr-core`,
`@confidentscan/image-processing` и `@confidentscan/text-layout`, одинаковые форматы и лимиты
файлов и один набор OCR-ресурсов.

## Требования

- Node.js 20.19+, 22.13+ или 24+;
- npm 10 или новее.

## Установка

Воспроизводимая установка из зафиксированного `package-lock.json`:

```bash
npm ci
```

## Запуск

Medical Parser (корневая команда делегирует в его workspace):

```bash
npm run dev
```

OCR Reader запускается отдельно, своей workspace-командой:

```bash
npm run dev --workspace @confidentscan/ocr-reader
```

Dev-сервер Vite печатает адрес в консоли. Перед запуском каждое приложение
синхронизирует свои OCR-ресурсы (хук `predev`).

## Сборка

Medical Parser собирается в корневой `dist/`:

```bash
npm run build
```

OCR Reader собирается в `apps/ocr-reader/dist/`:

```bash
npm run build --workspace @confidentscan/ocr-reader
```

Каждая сборка сначала проверяет типы TypeScript своего workspace, затем
выполняет `vite build`. Предпросмотр собранной версии — `npm run preview`
(Medical Parser) и `npm run preview --workspace @confidentscan/ocr-reader` (Reader).

## OCR-ресурсы

Worker Tesseract.js, WASM-ядро и языковые модели `rus`/`eng` собираются из
зафиксированных npm-пакетов скриптом `scripts/sync-ocr-assets.mjs` в каталог
`public/` соответствующего приложения и раздаются с того же origin:

```bash
npm run sync:ocr                                  # Medical Parser
npm run sync:ocr --workspace @confidentscan/ocr-reader    # OCR Reader
```

Синхронизация запускается автоматически перед `dev` и `build` и идемпотентна.
Ресурсы движка PaddleOCR (ONNX Runtime Web) — основного движка Medical Parser и
движка OCR Reader по умолчанию — готовятся отдельно командой
`npm run convert:paddleocr`. Версии, локальные пути, кэширование и порядок
обновления моделей — в `docs/ocr-assets.md` и `docs/paddleocr-onnx.md`.

## Качество и тесты

```bash
npm run lint         # ESLint
npm run format:check # проверка форматирования Prettier
npm run typecheck    # типы TypeScript всех workspace-ов
npm test             # однократный прогон Vitest
```

Группировка тестов, приёмочные чек-листы и поддерживаемые браузеры описаны в
`tests/README.md`. Порядок локальной разработки, точечных проверок и отладки —
в `docs/development.md`.

## Структура

```text
.
├── apps/
│   ├── medical-parser/   # @confidentscan/medical-parser
│   └── ocr-reader/       # @confidentscan/ocr-reader
├── packages/
│   ├── image-processing/ # @confidentscan/image-processing (нейтральные контракты растра)
│   ├── ocr-core/         # @confidentscan/ocr-core (нейтральные контракты и движки OCR)
│   └── text-layout/      # @confidentscan/text-layout (нейтральные алгоритмы разметки)
├── scripts/              # Node.js-скрипты уровня репозитория
├── tests/                # автоматические тесты Vitest
├── docs/                 # тематическая документация
├── infra/provision/      # скрипты провижининга VDS
└── dist/                 # production output Medical Parser (создаётся сборкой)
```

Слои и направление зависимостей Medical Parser описаны в
`apps/medical-parser/src/README.md`. Публичный API нейтрального пакета растра —
в `docs/image-processing.md`; общий контракт OCR-движков — в
`docs/ocr-engines.md`.

## Документация

- `docs/medical-parser.md` — назначение и сценарий Medical Parser.
- `docs/ocr-reader.md` — назначение и сценарий OCR Reader.
- `docs/ocr-engines.md` — общий контракт OCR-движков и добавление нового движка.
- `docs/ocr-assets.md` — OCR-ресурсы (Tesseract.js и PaddleOCR).
- `docs/paddleocr-onnx.md` — движок PaddleOCR и подготовка моделей.
- `docs/image-processing.md` — публичный API пакета обработки растра.
- `docs/ocr-regression.md` — регрессионное тестирование OCR.
- `docs/ocr-diagnostics.md` — диагностический dump и detector probe.
- `docs/development.md` — локальная разработка, проверки и отладка.
- `docs/deployment.md` — эксплуатация, сборка образов, публикация и
  развёртывание.
