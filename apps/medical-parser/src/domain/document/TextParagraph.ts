import type { TextParagraph as NeutralTextParagraph } from '@confidentscan/text-layout'
import type { TextLine } from '@/domain/document/TextLine.ts'

/**
 * Medical text paragraph: a neutral paragraph whose lines keep the medical
 * block type.
 *
 * The neutral paragraph model and its validator live in `@confidentscan/text-layout`;
 * the application binds the line type parameter to the medical {@link TextLine}
 * so the concrete block type carried by the grouped lines is preserved
 * statically. The application keeps importing the paragraph from this stable
 * path during the migration.
 */
export type TextParagraph = NeutralTextParagraph<TextLine>

/** Re-exported neutral validator of a {@link TextParagraph}. */
export { isTextParagraph } from '@confidentscan/text-layout'
