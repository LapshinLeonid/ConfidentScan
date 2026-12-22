// Static data shared by the functional smoke-test scenarios.
//
// The document is a small, deterministic PNG committed next to this module. It
// carries a fictional discharge with every field the Medical Parser extracts,
// so the scenarios exercise the real pipeline on a fixed input. Only data that
// is independent of any OCR result lives here: the fixture path and the fixed
// export column captions. The smoke test never asserts recognised text or
// extracted field values, so no expected OCR content is pinned.

import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** File name of the committed synthetic fixture, relative to this module. */
export const FIXTURE_FILE_NAME = 'fixture.png'

/** Absolute path of the committed synthetic fixture. */
export const FIXTURE_PATH = join(dirname(fileURLToPath(import.meta.url)), FIXTURE_FILE_NAME)

/**
 * Column captions of the exported workbook, in their required order.
 *
 * These captions are the fixed export contract, not a recognised value, so the
 * Medical Parser scenario checks the workbook structure against them while
 * leaving every data cell unconstrained.
 */
export const EXPECTED_HEADERS = [
  'ФИО',
  'История болезни',
  'Количество дней в стационаре',
  'Вид фибрилляции предсердий',
]
