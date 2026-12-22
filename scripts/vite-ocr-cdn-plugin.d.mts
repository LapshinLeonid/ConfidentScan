import type { Plugin } from 'vite'

/**
 * Create the OCR CDN rewrite/audit plugin.
 *
 * Returns:
 *   A Vite plugin that rewrites the known external CDN defaults to same-origin
 *   paths and fails the build when a forbidden host survives.
 */
export declare function createOcrCdnRewritePlugin(): Plugin
