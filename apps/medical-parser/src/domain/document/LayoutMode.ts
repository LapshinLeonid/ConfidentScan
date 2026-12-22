/**
 * Neutral layout mode re-exported from the shared text-layout package.
 *
 * The layout mode describes the source of the reconstructed structure and is
 * application-free, so it is defined once in `@confidentscan/text-layout`. The medical
 * application keeps importing it from this stable path during the migration.
 */
export {
  DEFAULT_LAYOUT_MODE,
  LAYOUT_MODES,
  isLayoutMode,
  type LayoutMode,
} from '@confidentscan/text-layout'
