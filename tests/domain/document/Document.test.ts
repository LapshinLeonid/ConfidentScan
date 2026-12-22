import { describe, expect, it } from 'vitest'

import type { Document } from '@/domain/document/Document.ts'
import type { DocumentSection } from '@/domain/document/DocumentSection.ts'

describe('Document', () => {
  it('is constructible without structural sections', () => {
    const document: Document = {
      id: 'doc-1',
      image: {
        id: 'img-1',
        name: 'doc.png',
        blob: new Blob(),
        width: 10,
        height: 10,
        mimeType: 'image/png',
      },
      status: 'uploaded',
    }

    expect(document.sections).toBeUndefined()
  })

  it('accepts structural sections', () => {
    const sections: readonly DocumentSection[] = [
      {
        type: 'medicalHistory',
        title: 'Анамнез заболевания',
        text: 'Пациент болеет ...',
        bounds: { x: 0, y: 0, width: 100, height: 20 },
      },
    ]

    const document: Document = {
      id: 'doc-1',
      image: {
        id: 'img-1',
        name: 'doc.png',
        blob: new Blob(),
        width: 10,
        height: 10,
        mimeType: 'image/png',
      },
      status: 'completed',
      sections,
    }

    expect(document.sections).toEqual(sections)
  })
})
