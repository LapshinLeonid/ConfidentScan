// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'

import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import type { BatchProcessingProgress } from '@/application/services/BatchProcessingService.ts'
import type { Document } from '@/domain/document/Document.ts'
import ProcessingStatus from '@/presentation/components/ProcessingStatus/ProcessingStatus.tsx'

afterEach(() => {
  cleanup()
})

/** Build a document with the given identifier and file name. */
function makeDocument(id: string, name = `${id}.png`): Document {
  return {
    id,
    image: {
      id: `${id}-image`,
      name,
      blob: new Blob([id]),
      width: 800,
      height: 600,
      mimeType: 'image/png',
    },
    status: 'uploaded',
  }
}

/** Build a batch processing progress event with sensible defaults. */
function progress(overrides: Partial<BatchProcessingProgress> = {}): BatchProcessingProgress {
  return {
    phase: 'recognizing',
    progress: 0,
    completedCount: 0,
    totalCount: 2,
    succeededCount: 0,
    failedCount: 0,
    currentDocumentId: null,
    ...overrides,
  }
}

describe('ProcessingStatus', () => {
  it('renders the idle state with an accessible empty progress bar', () => {
    render(<ProcessingStatus />)

    expect(screen.getByRole('heading', { name: 'Прогресс распознавания' })).toBeInTheDocument()
    expect(screen.getByText('Распознавание не запущено')).toBeInTheDocument()

    const bar = screen.getByRole('progressbar', { name: 'Общий прогресс пакета' })
    expect(bar).toHaveAttribute('data-testid', 'processing-progress')
    expect(bar).toHaveAttribute('aria-valuemin', '0')
    expect(bar).toHaveAttribute('aria-valuemax', '100')
    expect(bar).toHaveAttribute('aria-valuenow', '0')
    expect(bar).toHaveAttribute('aria-valuetext', 'Распознавание не запущено')
  })

  it('publishes the batch state through data attributes', () => {
    render(
      <ProcessingStatus
        progress={progress({
          phase: 'completed',
          progress: 1,
          completedCount: 3,
          totalCount: 3,
          succeededCount: 2,
          failedCount: 1,
        })}
      />,
    )

    const bar = screen.getByTestId('processing-progress')
    expect(bar).toHaveAttribute('data-phase', 'completed')
    expect(bar).toHaveAttribute('data-completed-count', '3')
    expect(bar).toHaveAttribute('data-total-count', '3')
    expect(bar).toHaveAttribute('data-succeeded-count', '2')
    expect(bar).toHaveAttribute('data-failed-count', '1')
  })

  it('renders the idle state when the progress is explicitly null', () => {
    render(<ProcessingStatus progress={null} />)

    expect(screen.getByText('Распознавание не запущено')).toBeInTheDocument()
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0')
  })

  it('announces the textual description through a polite live region', () => {
    render(
      <ProcessingStatus
        progress={progress({ phase: 'recognizing', progress: 0.5, completedCount: 1 })}
      />,
    )

    const status = screen.getByRole('status')
    expect(status).toHaveAttribute('aria-live', 'polite')
    expect(status).toHaveTextContent('Распознавание: обработано 1 из 2')
  })

  it('keeps the live region and the aria-valuetext in sync', () => {
    render(
      <ProcessingStatus
        progress={progress({ phase: 'extracting', progress: 0.5, completedCount: 1 })}
      />,
    )

    const bar = screen.getByRole('progressbar')
    const status = screen.getByRole('status')
    expect(bar).toHaveAttribute('aria-valuetext', 'Извлечение полей: обработано 1 из 2')
    expect(status).toHaveTextContent('Извлечение полей: обработано 1 из 2')
  })

  it('shows the overall batch progress as a percentage', () => {
    render(
      <ProcessingStatus progress={progress({ progress: 0.4, completedCount: 1, totalCount: 3 })} />,
    )

    const bar = screen.getByRole('progressbar')
    expect(bar).toHaveAttribute('aria-valuenow', '40')
    expect(screen.getByText('40%')).toBeInTheDocument()
  })

  it('shows the successful and failed document counts', () => {
    render(
      <ProcessingStatus
        progress={progress({
          progress: 0.75,
          completedCount: 3,
          totalCount: 4,
          succeededCount: 2,
          failedCount: 1,
        })}
      />,
    )

    expect(screen.getByText('Успешно: 2')).toBeInTheDocument()
    expect(screen.getByText('С ошибками: 1')).toBeInTheDocument()
  })

  it('shows the current document separately from the overall progress', () => {
    render(
      <ProcessingStatus
        progress={progress({
          progress: 0.4,
          completedCount: 1,
          totalCount: 3,
          currentDocumentId: 'b',
        })}
        documents={[makeDocument('a'), makeDocument('b', 'выписка.png')]}
      />,
    )

    expect(screen.getByText(/Текущий документ:/)).toBeInTheDocument()
    expect(screen.getByText('выписка.png')).toBeInTheDocument()
    // The current document does not leak into the overall fraction.
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '40')
  })

  it('falls back to the identifier when the current document is unknown', () => {
    render(
      <ProcessingStatus
        progress={progress({ currentDocumentId: 'missing' })}
        documents={[makeDocument('a')]}
      />,
    )

    expect(screen.getByText('missing')).toBeInTheDocument()
  })

  it('shows no current document when the service reports none', () => {
    render(<ProcessingStatus progress={progress({ currentDocumentId: null })} />)

    expect(screen.getByText('—')).toBeInTheDocument()
  })

  it('updates the displayed progress when the props change', () => {
    const { rerender } = render(
      <ProcessingStatus
        progress={progress({ progress: 0.25, completedCount: 1, totalCount: 4 })}
      />,
    )
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '25')

    rerender(
      <ProcessingStatus
        progress={progress({ progress: 0.75, completedCount: 3, totalCount: 4 })}
      />,
    )

    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '75')
    expect(screen.getByText('75%')).toBeInTheDocument()
    expect(screen.getByText('Распознавание: обработано 3 из 4')).toBeInTheDocument()
  })

  it('renders the completed state', () => {
    render(
      <ProcessingStatus
        progress={progress({
          phase: 'completed',
          progress: 1,
          completedCount: 3,
          totalCount: 3,
          succeededCount: 3,
        })}
      />,
    )

    expect(screen.getByText('Распознавание завершено: обработано 3 из 3')).toBeInTheDocument()
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100')
  })

  it('renders the failed state', () => {
    render(
      <ProcessingStatus
        progress={progress({ phase: 'failed', progress: 0.5, completedCount: 1, totalCount: 3 })}
      />,
    )

    expect(screen.getByText('Распознавание прервано из-за ошибки')).toBeInTheDocument()
    expect(screen.getByRole('progressbar')).toHaveAttribute(
      'aria-valuetext',
      'Распознавание прервано из-за ошибки',
    )
  })

  it('clamps an out-of-range fraction', () => {
    render(
      <ProcessingStatus progress={progress({ progress: 5, completedCount: 1, totalCount: 1 })} />,
    )

    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100')
  })

  it('treats a non-finite fraction as zero', () => {
    render(<ProcessingStatus progress={progress({ progress: Number.NaN })} />)

    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0')
  })

  it('exposes the current document through the title attribute for long names', () => {
    render(
      <ProcessingStatus
        progress={progress({
          progress: 0.1,
          completedCount: 0,
          totalCount: 1,
          currentDocumentId: 'a',
        })}
        documents={[makeDocument('a', 'очень длинное имя выписки.png')]}
      />,
    )

    expect(screen.getByText('очень длинное имя выписки.png')).toHaveAttribute(
      'title',
      'очень длинное имя выписки.png',
    )
  })

  it('marks the processing section as busy only while a run is in flight', () => {
    const { rerender } = render(<ProcessingStatus />)

    const region = screen.getByRole('region', { name: 'Прогресс распознавания' })
    expect(region).toHaveAttribute('aria-busy', 'false')

    rerender(<ProcessingStatus progress={progress({ phase: 'recognizing' })} />)
    expect(region).toHaveAttribute('aria-busy', 'true')

    rerender(<ProcessingStatus progress={progress({ phase: 'extracting' })} />)
    expect(region).toHaveAttribute('aria-busy', 'true')

    rerender(<ProcessingStatus progress={progress({ phase: 'completed', progress: 1 })} />)
    expect(region).toHaveAttribute('aria-busy', 'false')

    rerender(<ProcessingStatus progress={progress({ phase: 'failed' })} />)
    expect(region).toHaveAttribute('aria-busy', 'false')
  })

  it('drops the busy flag again when the progress is reset to idle', () => {
    const { rerender } = render(<ProcessingStatus progress={progress({ phase: 'recognizing' })} />)

    const region = screen.getByRole('region', { name: 'Прогресс распознавания' })
    expect(region).toHaveAttribute('aria-busy', 'true')

    rerender(<ProcessingStatus progress={null} />)
    expect(region).toHaveAttribute('aria-busy', 'false')
  })

  it('honours an explicit processing flag over the reported phase', () => {
    const { rerender } = render(
      <ProcessingStatus isProcessing progress={progress({ phase: 'completed', progress: 1 })} />,
    )

    const region = screen.getByRole('region', { name: 'Прогресс распознавания' })
    expect(region).toHaveAttribute('aria-busy', 'true')

    rerender(
      <ProcessingStatus isProcessing={false} progress={progress({ phase: 'recognizing' })} />,
    )
    expect(region).toHaveAttribute('aria-busy', 'false')
  })

  it('does not mutate the polite live region on fraction-only progress updates', () => {
    const { rerender } = render(
      <ProcessingStatus progress={progress({ progress: 0, completedCount: 1, totalCount: 5 })} />,
    )

    const status = screen.getByRole('status')
    const observer = new MutationObserver(() => undefined)
    observer.observe(status, { subtree: true, childList: true, characterData: true })

    for (let step = 1; step <= 50; step += 1) {
      rerender(
        <ProcessingStatus
          progress={progress({ progress: step / 50, completedCount: 1, totalCount: 5 })}
        />,
      )
    }

    const records = observer.takeRecords()
    observer.disconnect()

    expect(records).toHaveLength(0)
    expect(status).toHaveTextContent('Распознавание: обработано 1 из 5')
  })

  it('announces a new document through the polite live region when the count changes', () => {
    const { rerender } = render(
      <ProcessingStatus progress={progress({ progress: 0.2, completedCount: 1, totalCount: 5 })} />,
    )
    expect(screen.getByRole('status')).toHaveTextContent('Распознавание: обработано 1 из 5')

    rerender(
      <ProcessingStatus progress={progress({ progress: 0.4, completedCount: 2, totalCount: 5 })} />,
    )
    expect(screen.getByRole('status')).toHaveTextContent('Распознавание: обработано 2 из 5')
  })
})
