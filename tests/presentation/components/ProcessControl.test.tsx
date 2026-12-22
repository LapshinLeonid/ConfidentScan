// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'

import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import ProcessControl from '@/presentation/components/ProcessControl/ProcessControl.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('ProcessControl', () => {
  it('renders an active start button when the batch has documents', () => {
    render(<ProcessControl documentCount={2} />)

    expect(screen.getByRole('button', { name: 'Запустить распознавание' })).toBeEnabled()
  })

  it('exposes a stable test id on the start button', () => {
    render(<ProcessControl documentCount={2} />)

    expect(screen.getByTestId('batch-start-processing')).toBe(
      screen.getByRole('button', { name: 'Запустить распознавание' }),
    )
  })

  it('disables the start button for an empty batch', () => {
    render(<ProcessControl documentCount={0} />)

    expect(screen.getByRole('button', { name: 'Запустить распознавание' })).toBeDisabled()
  })

  it('disables the start button while a run is in flight', () => {
    render(<ProcessControl documentCount={3} isProcessingStarted />)

    expect(screen.getByRole('button', { name: 'Запустить распознавание' })).toBeDisabled()
  })

  it('shows a processing hint while a run is in flight', () => {
    render(<ProcessControl documentCount={3} isProcessingStarted />)

    expect(screen.getByText('Идёт распознавание…')).toBeInTheDocument()
  })

  it('shows the readiness hint for a non-empty idle batch', () => {
    render(<ProcessControl documentCount={3} />)

    expect(screen.getByText('Документы готовы к распознаванию')).toBeInTheDocument()
  })

  it('shows the empty hint for a batch without documents', () => {
    render(<ProcessControl documentCount={0} />)

    expect(
      screen.getByText('Добавьте хотя бы один документ, чтобы запустить распознавание'),
    ).toBeInTheDocument()
  })

  it('invokes the start callback once when the button is clicked', async () => {
    const onStartProcessing = vi.fn()
    render(<ProcessControl documentCount={1} onStartProcessing={onStartProcessing} />)

    await userEvent.click(screen.getByRole('button', { name: 'Запустить распознавание' }))

    expect(onStartProcessing).toHaveBeenCalledTimes(1)
  })

  it('does not invoke the start callback when the button is disabled', async () => {
    const onStartProcessing = vi.fn()
    render(<ProcessControl documentCount={0} onStartProcessing={onStartProcessing} />)

    await userEvent.click(screen.getByRole('button', { name: 'Запустить распознавание' }))

    expect(onStartProcessing).not.toHaveBeenCalled()
  })

  it('describes the start button with the hint that explains its state', () => {
    render(<ProcessControl documentCount={0} />)

    const button = screen.getByRole('button', { name: 'Запустить распознавание' })
    const describedBy = button.getAttribute('aria-describedby')
    expect(describedBy).not.toBeNull()

    const hint = document.getElementById(describedBy ?? '')
    expect(hint).toHaveTextContent('Добавьте хотя бы один документ, чтобы запустить распознавание')
  })

  it('exposes the disabled state through aria-disabled for an empty batch', () => {
    render(<ProcessControl documentCount={0} />)

    const button = screen.getByRole('button', { name: 'Запустить распознавание' })
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('aria-disabled', 'true')
  })

  it('exposes the disabled state through aria-disabled while a run is in flight', () => {
    render(<ProcessControl documentCount={3} isProcessingStarted />)

    const button = screen.getByRole('button', { name: 'Запустить распознавание' })
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('aria-disabled', 'true')
  })

  it('clears aria-disabled when the batch is ready to be processed', () => {
    render(<ProcessControl documentCount={2} />)

    const button = screen.getByRole('button', { name: 'Запустить распознавание' })
    expect(button).toBeEnabled()
    expect(button).toHaveAttribute('aria-disabled', 'false')
  })
})
