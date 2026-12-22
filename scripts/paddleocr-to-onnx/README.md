# Подготовка ONNX-моделей PaddleOCR

Скрипт `convert.py` воспроизводимо скачивает закреплённые готовые ONNX-экспорты
PP-OCRv5 и словарь, проверяет SHA-256 и размер каждого артефакта и складывает их
в `models/paddleocr/`, откуда `scripts/sync-ocr-assets.mjs` копирует их в
`apps/medical-parser/public/paddleocr/` для офлайн-движка в браузере.

## Требования

Только Python со стандартной библиотекой. Модели не конвертируются локально:
PP-OCRv5 выложен под PaddlePaddle 3.x в формате PIR, который закреплённый
`paddle2onnx` не разбирает, поэтому используются готовые ONNX-файлы из проекта
RapidOCR (ModelScope, релиз `v3.10.0`), закреплённые по SHA-256.

## Запуск

```bash
npm run convert:paddleocr
# эквивалентно:
python3 scripts/paddleocr-to-onnx/convert.py --output-dir models/paddleocr
```

Артефакты (`*.onnx`, словарь) — это крупные бинарные файлы, они не хранятся в
репозитории (см. `.gitignore`). Запускать скрипт нужно один раз; повторный
запуск использует кэш `.cache/paddleocr/` и проверяет контрольные суммы.

## Зафиксированные источники

| Артефакт                         | Источник (RapidOCR `v3.10.0`)                                          | SHA-256              |
| -------------------------------- | ---------------------------------------------------------------------- | -------------------- |
| `ch_PP-OCRv5_det_mobile.onnx`    | `onnx/PP-OCRv5/det/ch_PP-OCRv5_det_mobile.onnx`                        | `4d97c44a…c6ae78ae`  |
| `eslav_PP-OCRv5_rec_mobile.onnx` | `onnx/PP-OCRv5/rec/eslav_PP-OCRv5_rec_mobile.onnx`                     | `08705d67…c489aab`   |
| `ppocrv5_eslav_dict.txt`         | `paddle/PP-OCRv5/rec/eslav_PP-OCRv5_rec_mobile/ppocrv5_eslav_dict.txt` | `3e95f158…e7ee5e6eb` |

Источник — `https://www.modelscope.cn/models/RapidAI/RapidOCR` (релиз
`v3.10.0`). SHA-256 и размеры совпадают с `default_models.yaml` этого релиза и
продублированы в `packages/ocr-core/src/paddleOcrAssets.ts`.

Обе модели собраны с `opset 14` и проверены прогоном в
`onnxruntime-web@1.31.1` (WASM-бэкенд). Распознаватель обучен с
`use_space_char` и выдаёт `timeSteps x 519` классов: 517 символов словаря плюс
пробел плюс CTC blank.
