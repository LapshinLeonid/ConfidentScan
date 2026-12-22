# Структура `src`

Это исходный код приложения в workspace `apps/medical-parser` (пакет
`@confidentscan/medical-parser`). Код разделён на слои: OCR-движки, анализ разметки,
извлечение полей и экспорт добавлялись поэтапно, не перестраивая проект, и
теперь реализованы в соответствующих слоях. Общее описание монорепозитория и
команд сборки — в корневом `README.md`.

```text
src/
├── app/
│   ├── App.tsx
│   ├── composition/
│   ├── state/
│   └── styles/
├── presentation/
│   ├── components/
│   └── pages/
├── application/
│   ├── ports/
│   ├── services/
│   └── types/
├── domain/
│   ├── diagnostics/
│   ├── document/
│   ├── extraction/
│   ├── image/
│   └── ocr/
├── infrastructure/
│   ├── excel/
│   ├── ocr/
│   └── workers/
└── shared/
    ├── config/
    ├── types/
    └── utils/
```

## Назначение слоёв

- `app` — сборка приложения: корневой компонент, состояние пачки (`app/state`),
  глобальные стили и composition root сервисов (`app/composition`).
- `presentation` — компоненты и страницы пользовательского интерфейса.
- `application` — сценарии использования и сервисы-оркестраторы.
- `domain` — доменные сущности; контракт OCR-движка и прочие нейтральные
  контракты импортируются из `@confidentscan/ocr-core`, а `domain/ocr` оставляет только
  медицинские расширения (`MedicalOCRDocument`, `MedicalTextBlock`, политику и
  стратегию retry префикса, медицинские сообщения об ошибках).
- `infrastructure` — технические реализации: медицинские адаптеры движков
  Tesseract.js и PaddleOCR за контрактом `OCREngine` (сами движки и нейтральные
  технические компоненты OCR живут в `@confidentscan/ocr-core`), Web Workers,
  медицинское наблюдение растра и экспорт SheetJS.
- `shared` — общие типы, конфигурация и утилиты без бизнес-логики.

## Направление зависимостей

```text
presentation ──▶ application ──▶ domain
      │               ▲
      ▼               │
  infrastructure ─────┘
```

- `presentation` зависит от `application`, а `application` — от `domain`.
- `infrastructure` реализует порты, объявленные в `application` (например,
  `ExcelExporter`) и `domain`, поэтому зависит от обоих слоёв; обратные связи
  `application`/`domain` → `infrastructure` и `domain` → `presentation`
  запрещены.
- `shared` не зависит от остальных слоёв; остальные слои могут использовать
  `shared`.
- Циклические и «обратные» импорты между слоями не допускаются.

## Изображения и документы

`ImageSource.blob` хранит оригинальные байты загруженного файла, один раз
скопированные в память при приёме файла. Копия отвязывает документ от ссылки
на файл, выданной системным диалогом выбора: на мобильных платформах такая
ссылка перестаёт читаться после завершения сеанса выбора. Изображение не
перекодируется, не изменяется и не сериализуется в JSON. Предобработка и
распознавание на следующих этапах работают с копией изображения и не меняют
`ImageSource`.

`BatchUploadResult` находится в `application/types`: он объединяет принятые
`Document` и отклонённые файлы и поэтому относится к сценарному слою.
В `shared/types/upload.ts` остаются только доменно-независимые коды ошибок,
`RejectedFile` и их guard.

## Импорты

Path-alias `@/*` указывает на `apps/medical-parser/src/*` и настроен согласованно в
`vite.config.ts` и `tsconfig.json`:

```ts
import App from '@/app/App.tsx'
```

Нейтральные контракты растра и операции обработки растра вынесены в общий пакет
`@confidentscan/image-processing`, нейтральные контракты и реализации OCR (тип задания,
результат, геометрия, нативная иерархия, техническая диагностика, порт движка,
движки Tesseract.js и PaddleOCR, нейтральные технические компоненты) — в
`@confidentscan/ocr-core`, а нейтральные алгоритмы разметки — в `@confidentscan/text-layout`.
Все три пакета предоставляют публичные точки входа и разрешаются через npm
Workspaces; приложение не дублирует их реализацию и не содержит
модулей-реэкспортов этих нейтральных функций.

Приложение импортирует нейтральные контракты, операции предобработки растра,
нейтральные движки и алгоритмы напрямую из публичных точек входа пакетов
(`@confidentscan/ocr-core`, разрешённые subpaths движков `@confidentscan/ocr-core/tesseract` и
`@confidentscan/ocr-core/paddleocr`, `@confidentscan/image-processing`, `@confidentscan/text-layout`).
Технические модули-реэкспорты в `infrastructure/ocr` и `domain/ocr` удалены;
app-барели (`domain`, `domain/ocr`, `infrastructure/ocr`,
`infrastructure/workers`) не являются альтернативной точкой входа для
нейтральных функций и не импортируют тяжёлые engine subpaths статически.
`infrastructure/ocr` оставляет только медицинские адаптеры (описатель
предобработки, блок-энричер, профиль растра) и composition root worker-а,
а `ImageSource` — это app-alias нейтрального `OCRImageSource` без второго
описания контракта. Медицинские расширения (например, `MedicalOCRDocument` с
retry-доказательством префикса) остаются на стороне приложения.

Границы слоёв, направления зависимостей пакетов, запрет обхода публичных
exports и отсутствие циклов закреплены тестом
`tests/infra/architecture-boundaries.test.ts`.
