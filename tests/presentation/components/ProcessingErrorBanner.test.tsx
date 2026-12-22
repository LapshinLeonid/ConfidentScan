// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'

import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import ProcessingErrorBanner from '@/presentation/components/ProcessingErrorBanner/ProcessingErrorBanner.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('ProcessingErrorBanner', () => {
  it('renders nothing without a message', () => {
    const { container } = render(<ProcessingErrorBanner />)

    expect(container).toBeEmptyDOMElement()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('renders nothing for a blank message', () => {
    render(<ProcessingErrorBanner message="   " />)

    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('announces the message through an alert live region', () => {
    render(<ProcessingErrorBanner message="Движок OCR не запустился" />)

    expect(screen.getByRole('alert')).toHaveTextContent('Движок OCR не запустился')
  })

  it('trims the displayed message', () => {
    render(<ProcessingErrorBanner message="  ошибка  " />)

    expect(screen.getByRole('alert')).toHaveTextContent('ошибка')
  })

  it('renders no retry button when no callback is provided', () => {
    render(<ProcessingErrorBanner message="boom" />)

    expect(screen.queryByRole('button', { name: 'Повторить запуск' })).not.toBeInTheDocument()
  })

  it('invokes the retry callback once when clicked', async () => {
    const onRetry = vi.fn()
    render(<ProcessingErrorBanner message="boom" onRetry={onRetry} />)

    await userEvent.click(screen.getByRole('button', { name: 'Повторить запуск' }))

    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it('disables the retry button when retry is unavailable', () => {
    render(<ProcessingErrorBanner message="boom" onRetry={vi.fn()} isRetryDisabled />)

    expect(screen.getByRole('button', { name: 'Повторить запуск' })).toBeDisabled()
  })

  it('exposes the retry availability through aria-disabled', () => {
    const { rerender } = render(
      <ProcessingErrorBanner message="boom" onRetry={vi.fn()} isRetryDisabled />,
    )
    expect(screen.getByRole('button', { name: 'Повторить запуск' })).toHaveAttribute(
      'aria-disabled',
      'true',
    )

    rerender(<ProcessingErrorBanner message="boom" onRetry={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Повторить запуск' })).toHaveAttribute(
      'aria-disabled',
      'false',
    )
  })
})
