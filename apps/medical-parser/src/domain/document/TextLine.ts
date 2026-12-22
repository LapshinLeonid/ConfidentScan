import type { TextLine as NeutralTextLine } from '@confidentscan/text-layout'
import type { TextBlock } from '@/domain/ocr/OCRDocument.ts'

/**
 * Medical text line: a neutral line whose blocks keep the medical extension.
 *
 * The neutral line model and its validator live in `@confidentscan/text-layout`; the
 * application binds the block type parameter to the medical {@link TextBlock}
 * (the neutral block enriched with the prefix-retry evidence), so the concrete
 * block type is preserved statically and no extension is widened or cast away
 * when a line is built. The application keeps importing the line from this
 * stable path during the migration.
 */
export type TextLine = NeutralTextLine<TextBlock>

/** Re-exported neutral validator of a {@link TextLine}. */
export { isTextLine } from '@confidentscan/text-layout'
