# `@confidentscan/image-processing`: публичный API и медицинская граница

Документ описывает стабильный публичный API общего пакета обработки растра
`packages/image-processing` (workspace `@confidentscan/image-processing`) и границу, за
которой остаются предметные (медицинские) правила. Он дополняет JSDoc в
`packages/image-processing/src`.

## Назначение и границы

Пакет владеет нейтральными контрактами растра и универсальными операциями:
доступом к растру, конвейером предобработки изображения перед OCR, диагностикой
предобработки и общим техническим контрактом загрузки (поддерживаемые форматы,
лимиты размера файла и числа пикселей, разбор заголовка, нейтральная проверка
файла и снимок байтов в память). Лимит числа файлов в пачке остаётся политикой
приложения и в пакет не входит. Пакет не зависит от OCR-движков, модели
документа, приложений и `@confidentscan/ocr-core`; он также не содержит медицинских
правил. Оба приложения (Medical Parser и OCR Reader) используют этот пакет как
единственный источник технической проверки и подготовки изображений.

## Точка входа и интеграционный контракт

- Пакет: `@confidentscan/image-processing` (приватный workspace `packages/*`).
- Единственная публичная точка входа: `packages/image-processing/src/index.ts`;
  в `package.json` она зафиксирована как `exports['.'] = './src/index.ts'`.
- Потребители импортируют пакет только как `@confidentscan/image-processing` (через npm
  Workspaces). Импорт внутренних файлов пакета (`@confidentscan/image-processing/src/...`
  или относительных путей в `packages/image-processing`) запрещён.
- Пакет не использует path-alias приложения `@/*`: в
  `packages/image-processing/tsconfig.json` карта `paths` переопределена пустой,
  поэтому пакет физически не может разрешить код приложения.
- Пакет не импортирует приложения и `@confidentscan/ocr-core`; граф исходников пакета
  ациклический.

## Публичный API

### Загрузка и валидация изображений (`imageUpload.ts`, `imageHeader.ts`, `imageValidation.ts`, `imageSnapshot.ts`)

- `SUPPORTED_IMAGE_MIME_TYPES`, `SUPPORTED_IMAGE_EXTENSIONS`, `MAX_FILE_SIZE_BYTES`,
  `MAX_IMAGE_PIXELS`, `isSupportedImageMimeType`, `isSupportedImageExtension`,
  `normalizeMimeType` — нейтральный технический контракт форматов и лимитов
  (25 МиБ на файл, 40 Мп на изображение); лимит пачки и локализация остаются
  политикой приложения;
- `readImageHeader(blob)` — разбор размеров из заголовка JPEG/PNG/WebP без
  декодирования;
- `validateImageFile(file, options?)` — проверка формата по MIME/расширению и
  magic bytes, лимитов размера и пикселей, успешного декодирования; возвращает
  типизированный код (`ImageValidationErrorCode`) и данные лимита без
  локализованного текста;
- `snapshotFile(file)` — копирование исходных байтов в память с сохранением
  метаданных `File` без перекодирования;
- `ImageHeader`, `DecodedImageDimensions`, `ImageDecoder`, `ImageValidationOptions`,
  `ImageValidationSuccess`, `ImageValidationFailure`, `ImageValidationResult` —
  контракты загрузки.

### Доступ к растру (`raster.ts`)

- `createCanvasRaster()` — создаёт `RasterAccessor` поверх canvas API браузера;
- `RasterAccessor`, `RasterSource`, `RasterCropBox`, `RasterCropRotation` —
  контракты доступа, декодирования и обрезки растра;
- `RasterUnavailableError` — ошибка недоступности canvas/декодера.

### Конвейер предобработки (`preprocessImage.ts`)

Геометрия deskew разделена на модули: `deskewTextLines.ts` владеет поиском
текстовых линий (ink map, column profiles, peaks, `traceTextLines`, оценка
наклона и residual), `skewModel.ts` — расчётом skew model
(`rejectSlopeOutliers`, `smoothSlopes`, `fitSkewModel`, `fitLinearSkewModel`,
`evaluateSkew`, сравнение моделей), а общий `median` живёт в `median.ts`.
Выбор победившей модели и ремап растра остаются в `preprocessImage.ts`.

- `preprocessImageForOCR(blob, options?, profile?)` — нейтральный конвейер:
  декодирование, выравнивание геометрии (deskew), масштабирование, фильтрация и
  бинаризация; возвращает `PreprocessedImage`;
- `ImagePreprocessOptions`, `PreprocessedImage`, `BinarizationMode` — входные
  опции и результат;
- `PreprocessingProfile<TObservation>`, `PreprocessingRasterView` — точка
  расширения для наблюдения потребителя на каноническом растре;
- `DEFAULT_IMAGE_PREPROCESS_OPTIONS`, `DESKEW_METRIC_VERSION` — значения по
  умолчанию и версия метрики;
- `normalizeImageGeometry`, `GeometryNormalizationOptions`,
  `GeometryNormalizationResult`, `GeometryNormalizationDiagnostics`,
  `DEFAULT_GEOMETRY_NORMALIZATION_OPTIONS`, `rejectSlopeOutliers`, `SkewSample` —
  геометрическая нормализация и её диагностика.
- `buildOCRPreprocessingDiagnostics(preprocessed, options)` — нейтральный
  маппер результата предобработки в `OCRPreprocessingDiagnostics`; его может
  переиспользовать нейтральный потребитель (например, OCR Reader), а
  потребитель с предметным наблюдением расширяет результат своим полем;
- `toDeskewDiagnostics(result)` — нейтральный маппер результата выравнивания в
  `DeskewDiagnostics`.

### Диагностика предобработки (`preprocessingDiagnostics.ts`)

- `OCRPreprocessingDiagnostics` — нейтральное описание применённой
  предобработки;
- `DeskewDiagnostics`, `DeskewCandidateDiagnostics`, `DeskewRowRange`,
  `DeskewScoreRange`, `SkewModelDiagnostics`, `SkewKnotDiagnostics`,
  `SkewModelKind` — детали выравнивания;
- `RasterDimensions` — размер растра.

## Координатная семантика

Наблюдение профиля (`PreprocessingProfile.observe`) выполняется на
выпрямленном каноническом растре в исходном пиксельном пространстве
декодированного изображения, до бинаризации и до движко-специфичного
масштабирования. Поэтому координаты наблюдения и блоков OCR находятся в одной
системе и не зависят от масштаба конкретного движка.

## Обработка ошибок и ограничения исполнения

- Если canvas API или декодер недоступны, `createCanvasRaster()` бросает
  `RasterUnavailableError`, а `preprocessImageForOCR` деградирует до возврата
  исходных байтов: `PreprocessedImage.preprocessed === false`.
- Пакет не обращается к DOM напрямую, кроме canvas API, и не создаёт
  OCR-движок, поэтому безопасен для запуска в Web Worker и в браузере.
- Реальные результаты распознавания пакет не производит и не утверждает: он
  готовит растр, распознавание остаётся за OCR-движком.

## Медицинская граница

Пакет не знает о медицинских документах. Единственная предметная операция —
наблюдение тёмной нижней панели фотографируемого медицинского интерфейса —
остаётся в приложении:

- `apps/medical-parser/src/domain/ocr/BottomInterfaceBand.ts` — предметный
  контракт полосы;
- `apps/medical-parser/src/infrastructure/ocr/bottomInterfaceBand.ts` — алгоритм
  детекции;
- `apps/medical-parser/src/infrastructure/ocr/medicalPreprocessingProfile.ts` —
  медицинский `PreprocessingProfile`, который композиция worker-а инъектирует в
  оба OCR-движка;
- `apps/medical-parser/src/domain/ocr/OCRPreprocessing.ts` — предметный
  `MedicalPreprocessingDiagnostics`, расширяющий нейтральный
  `OCRPreprocessingDiagnostics`.

Профиль несёт поведение и никогда не сериализуется и не передаётся через
`postMessage`; через границу worker-а передаются только сериализуемые опции
предобработки.

## Архитектурные проверки

- `packages/image-processing/tests/packageContract.test.ts` — приватный
  workspace, публичная точка входа, стабильный список публичного API, пустой
  `paths` в конфигурации пакета, ациклический граф исходников, отсутствие
  импортов приложения и `@confidentscan/ocr-core`.
- `tests/infra/image-processing-consumers.test.ts` — удаление переходного
  re-export, доступ потребителей только через публичную точку входа, импорт
  общих операций из публичного API, отсутствие предметных маркеров в пакете.
