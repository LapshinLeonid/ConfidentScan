# Локальная разработка

Документ описывает локальную разработку обоих приложений: окружение, команды
запуска, проверок, подготовки OCR-ресурсов и сборки, а также отладку. Назначение
приложений и их различия — в `README.md`; эксплуатация, сборка образов и
развёртывание — в `docs/deployment.md`.

## Окружение

- Node.js 20.19+, 22.13+ или 24+ и npm 10 или новее (версии заданы в `engines`
  корневого `package.json`).
- Репозиторий — монорепозиторий на npm Workspaces: корневой `package.json`
  приватный и объявляет workspace-каталоги `apps/*` и `packages/*`; единственный
  `package-lock.json` в корне покрывает все workspace.
- Python 3 нужен только для подготовки моделей PaddleOCR
  (`npm run convert:paddleocr`).

Установка зависимостей:

```bash
npm ci
```

## Запуск приложений

Команды выполняются из корня репозитория. Корневые `dev`/`build`/`preview`
делегируют в workspace Medical Parser, поэтому их не следует выдавать за
команды OCR Reader:

```bash
npm run dev                                 # Medical Parser (Vite dev server)
npm run dev --workspace @confidentscan/ocr-reader   # OCR Reader
```

Перед запуском каждое приложение синхронизирует свои OCR-ресурсы (хук
`predev`), поэтому отдельно вызывать `sync:ocr` не нужно. Адрес dev-сервера
печатает Vite.

## Проверки

```bash
npm run lint         # ESLint, без предупреждений
npm run lint:fix     # автоисправление замечаний ESLint
npm run format       # форматирование Prettier
npm run format:check # проверка форматирования
npm run typecheck    # типы: корневой tsconfig, оба приложения, tsconfig.node
npm test             # однократный прогон Vitest
```

`npm run typecheck` проверяет корневой `tsconfig.json`, конфигурации обоих
приложений и `tsconfig.node.json`. Каждый workspace имеет собственный
`typecheck`, который покрывает только его исходники, используемые общие пакеты и
его Vite-конфигурацию, поэтому ошибка типов в одном приложении не блокирует
другое:

```bash
npm run typecheck --workspace @confidentscan/medical-parser
npm run typecheck --workspace @confidentscan/ocr-reader
```

Во время реализации запускайте только тесты, покрывающие затронутые
компоненты, — точечно:

```bash
npx --no-install vitest run tests/application/services/TextLayoutAnalyzer.test.ts
npx --no-install vitest run tests/integration/uiProcessingFlow.test.tsx
npx --no-install vitest run tests/infra/monorepo-structure.test.ts
```

Полный набор тестов, покрытие, линт и типизацию выполняет CI/CD; не дублируйте
их локально и не запускайте `npm test` как замену точечным прогонам. Структура
тестов, приёмочные чек-листы и поддерживаемые браузеры — в `tests/README.md`.

## OCR-ресурсы

Ресурсы Tesseract.js (worker, WASM-ядро, языковые модели `rus`/`eng`) собираются
из зафиксированных npm-пакетов в `public/` соответствующего приложения:

```bash
npm run sync:ocr                                  # Medical Parser
npm run sync:ocr --workspace @confidentscan/ocr-reader    # OCR Reader
```

Синхронизация запускается автоматически перед `dev` и `build` и идемпотентна.
Ресурсы PaddleOCR готовятся отдельно и остаются необязательными в обычном
локальном запуске:

```bash
npm run convert:paddleocr
```

Проверка ресурсов в собранном bundle:

```bash
npm run verify:ocr-assets                                  # Medical Parser
npm run verify:ocr-assets --workspace @confidentscan/ocr-reader    # OCR Reader
```

Версии, локальные пути, кэширование и порядок обновления моделей описаны в
`docs/ocr-assets.md`; движок PaddleOCR и подготовка его моделей — в
`docs/paddleocr-onnx.md`.

## Сборка

```bash
npm run build                                  # Medical Parser → корневой dist/
npm run build --workspace @confidentscan/ocr-reader    # OCR Reader → apps/ocr-reader/dist/
npm run preview                                # предпросмотр Medical Parser
npm run preview --workspace @confidentscan/ocr-reader  # предпросмотр OCR Reader
```

Каждая сборка сначала прогоняет `typecheck` своего workspace, затем
`vite build`. Production-сборка Medical Parser остаётся в корневом `dist/` как
переходный контракт: `Dockerfile` копирует `/app/dist`, а отдельного
`apps/medical-parser/dist/` нет. Локальная сборка без ресурсов PaddleOCR не
является production-ready — оба официальных образа собираются в строгом режиме.
Сборка и проверка Docker-образов описаны в `docs/deployment.md`.

## Локальная отладка

- Продуктовый интерфейс Medical Parser не предлагает выбора движка,
  предобработки, источника разметки или диагностики: приложение всегда
  распознаёт движком PaddleOCR с включённой предобработкой, а источник разметки
  зафиксирован политикой приложения. Текстовый диагностический отчёт о стадиях
  конвейера и сравнение альтернативных конфигураций доступны только через
  внутренний инструментарий: непубличные страницы `recognition-probe` и
  `detector-probe` собираются отдельной командой `npm run build:ocr-tooling` в
  каталог `dist-ocr-tooling/` и не входят в публичную production-сборку. Их
  назначение, запуск и происхождение результатов описаны в
  `docs/ocr-regression.md` и `docs/ocr-diagnostics.md`.
- Распознавание выполняется в Web Worker, а код тяжёлых OCR-движков
  загружается лениво: конкретный движок попадает в отдельный чанк и
  скачивается только тогда, когда он действительно выбран.
- В DevTools не должно быть сетевых запросов к внешним CDN: все OCR-ресурсы
  раздаются с origin приложения.
