import { describe, expect, it } from 'vitest'

import { projectReaderRun } from '../../../apps/ocr-reader/src/application/services/projectReaderRun.ts'
import type { OCRDocument, OCRTask, OCRTaskOutcome } from '@confidentscan/ocr-core'

/** Build a minimal neutral task with the given identifier. */
function task(id: string): OCRTask {
  return {
    id,
    image: {
      id: `img-${id}`,
      name: `${id}.png`,
      blob: new Blob(['pixels'], { type: 'image/png' }),
      width: 100,
      height: 200,
      mimeType: 'image/png',
    },
  }
}

/** Build a neutral document whose text is exactly the given value. */
function document(text: string): OCRDocument {
  return {
    imageWidth: 100,
    imageHeight: 200,
    text,
    blocks: [{ id: 'block-0', text }],
  }
}

/** Build a recognized outcome for the given task. */
function recognized(taskId: string, text: string): OCRTaskOutcome {
  return { taskId, result: { status: 'recognized', document: document(text) } }
}

/** Build a failed outcome for the given task. */
function failed(taskId: string): OCRTaskOutcome {
  return {
    taskId,
    result: { status: 'failed', error: { code: 'recognition_failed', message: 'boom' } },
  }
}

describe('projectReaderRun', () => {
  it('keeps one independent result per file in input order', () => {
    const tasks = [task('a'), task('b'), task('c')]
    const result = projectReaderRun(tasks, [
      recognized('a', 'First'),
      recognized('b', 'Second\nline'),
      recognized('c', 'Third'),
    ])

    expect(result.files.map((file) => file.status)).toEqual([
      'recognized',
      'recognized',
      'recognized',
    ])
    expect(result.files.map((file) => file.taskId)).toEqual(['a', 'b', 'c'])
    expect(result.files.map((file) => file.document?.text)).toEqual([
      'First',
      'Second\nline',
      'Third',
    ])
  })

  it('maps outcomes back by taskId and re-emits them in input order', () => {
    const tasks = [task('a'), task('b'), task('c')]
    const result = projectReaderRun(tasks, [
      recognized('c', 'C'),
      recognized('a', 'A'),
      recognized('b', 'B'),
    ])

    expect(result.files.map((file) => file.taskId)).toEqual(['a', 'b', 'c'])
    expect(result.files.map((file) => file.document?.text)).toEqual(['A', 'B', 'C'])
  })

  it('marks an empty or whitespace-only document as empty and keeps its document', () => {
    const tasks = [task('a'), task('b'), task('c')]
    const result = projectReaderRun(tasks, [
      recognized('a', 'A'),
      recognized('b', '   \n\t '),
      recognized('c', ''),
    ])

    expect(result.files.map((file) => file.status)).toEqual(['recognized', 'empty', 'empty'])
    // An empty document still keeps its full neutral document.
    expect(result.files[1]?.document?.text).toBe('   \n\t ')
  })

  it('reports a failed file through its structured error without a document', () => {
    const tasks = [task('a'), task('b'), task('c')]
    const result = projectReaderRun(tasks, [
      recognized('a', 'A'),
      failed('b'),
      recognized('c', 'C'),
    ])

    expect(result.files.map((file) => file.status)).toEqual(['recognized', 'failed', 'recognized'])
    expect(result.files[1]?.error).toEqual({ code: 'recognition_failed', message: 'boom' })
    expect(result.files[1]?.document).toBeNull()
    expect(result.files[0]?.document?.text).toBe('A')
    expect(result.files[2]?.document?.text).toBe('C')
  })

  it('preserves the full neutral document without mutating it', () => {
    const tasks = [task('a')]
    const original = document('Content')
    const outcomes: OCRTaskOutcome[] = [
      { taskId: 'a', result: { status: 'recognized', document: original } },
    ]

    const result = projectReaderRun(tasks, outcomes)

    expect(result.files[0]?.document).toBe(original)
    expect(original.text).toBe('Content')
  })

  it('reports a missing outcome as a failure instead of inventing a document', () => {
    const result = projectReaderRun([task('a')], [])

    expect(result.files[0]?.status).toBe('failed')
    expect(result.files[0]?.document).toBeNull()
    expect(result.files[0]?.error?.code).toBe('unknown_error')
  })

  it('distinguishes an all-empty batch from a full failure', () => {
    const empty = projectReaderRun(
      [task('a'), task('b')],
      [recognized('a', ' '), recognized('b', '')],
    )
    expect(empty.files.map((file) => file.status)).toEqual(['empty', 'empty'])

    const full = projectReaderRun([task('a'), task('b')], [failed('a'), failed('b')])
    expect(full.files.map((file) => file.status)).toEqual(['failed', 'failed'])
  })

  it('keeps two same-named files as independent results addressed by task id', () => {
    const tasks = [task('first'), task('second')]
    const result = projectReaderRun(tasks, [
      recognized('first', 'первый'),
      recognized('second', 'второй'),
    ])

    expect(result.files.map((file) => file.taskId)).toEqual(['first', 'second'])
    expect(result.files.map((file) => file.document?.text)).toEqual(['первый', 'второй'])
  })
})
