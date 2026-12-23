import { existsSync, readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import { repoPath } from '../helpers/paths.ts'

// The OCR Reader is a client-side application, so its indexable shell must be
// present in the source HTML and copied verbatim by Vite. These checks read the
// real source files (never the documentation) and assert the static SEO shell,
// the stable identity marker, the local-only resources and the crawl files, so
// a regression that drops the shell, adds an external dependency or breaks the
// canonical metadata fails here instead of in production.

const READER_DIR = 'apps/ocr-reader'
const indexHtml = readFileSync(repoPath(READER_DIR, 'index.html'), 'utf8')
const publicDir = repoPath(READER_DIR, 'public')

const TITLE = 'Распознать текст с картинки онлайн конфиденциально — ConfidentScan'
const DESCRIPTION =
  'Бесплатный OCR для фото, скриншотов и документов. ' +
  'Распознавайте русский и английский текст в браузере ' +
  'без отправки изображений и результата на сервер.'
const CANONICAL = 'https://confidentscan.ru/'
const SOURCE_REPO = 'https://github.com/LapshinLeonid/ConfidentScan'

/** Read a UTF-8 file from the Reader `public/` directory. */
const readPublic = (name: string): string =>
  readFileSync(repoPath(READER_DIR, 'public', name), 'utf8')

/** Extract the `content` attribute of the first `<meta>` matching `name`/`property`. */
const metaContent = (attribute: 'name' | 'property', value: string): string | undefined => {
  const pattern = new RegExp(`<meta\\s+[^>]*${attribute}="${value}"[^>]*content="([^"]*)"`, 'i')
  return indexHtml.match(pattern)?.[1]
}

describe('OCR Reader static SEO shell', () => {
  it('declares the document language and a single visible H1', () => {
    expect(indexHtml).toContain('<html lang="ru">')

    // The H1 must be indexable, so it must not live inside `noscript`.
    const withoutNoscript = indexHtml.replace(/<noscript[\s\S]*?<\/noscript>/gi, '')
    const headings = withoutNoscript.match(/<h1\b[^>]*>[\s\S]*?<\/h1>/gi) ?? []
    expect(headings).toHaveLength(1)
    expect(headings[0]).toContain('Конфиденциальное распознавание текста с изображений')

    // The brand and the supporting subtitle are visible static content too.
    expect(withoutNoscript).toContain('ConfidentScan')
    expect(withoutNoscript).toContain(
      'Бесплатный онлайн-OCR для изображений с личной, рабочей и другой чувствительной',
    )
  })

  it('mounts React into the existing #root right after the static header', () => {
    const headerEnd = indexHtml.indexOf('</header>')
    const rootIndex = indexHtml.indexOf('id="root"')
    expect(headerEnd).toBeGreaterThan(-1)
    expect(rootIndex).toBeGreaterThan(headerEnd)
    expect(indexHtml).toContain('src="/src/main.tsx"')
  })

  it('carries a stable application identity marker', () => {
    expect(indexHtml).toContain('<meta name="app-identity" content="ocr-reader" />')
  })

  it('carries a meaningful title and description of a sane length', () => {
    expect(metaContent('name', 'description')).toBe(DESCRIPTION)
    expect(DESCRIPTION.length).toBeGreaterThanOrEqual(50)
    expect(DESCRIPTION.length).toBeLessThanOrEqual(200)

    const title = indexHtml.match(/<title>([\s\S]*?)<\/title>/i)?.[1]
    expect(title).toBe(TITLE)
    expect(title?.length).toBeGreaterThanOrEqual(30)
    expect(title?.length).toBeLessThanOrEqual(70)
  })

  it('declares the canonical URL and the Open Graph metadata', () => {
    expect(indexHtml).toContain(`<link rel="canonical" href="${CANONICAL}" />`)
    expect(metaContent('property', 'og:title')).toBe(TITLE)
    expect(metaContent('property', 'og:description')).toBe(DESCRIPTION)
    expect(metaContent('property', 'og:url')).toBe(CANONICAL)
    expect(metaContent('property', 'og:type')).toBe('website')
    expect(metaContent('property', 'og:site_name')).toBe('ConfidentScan')
    expect(metaContent('property', 'og:locale')).toBe('ru_RU')
    // No fabricated image, review or rating metadata.
    expect(indexHtml).not.toContain('og:image')
    expect(indexHtml).not.toContain('og:rating')
  })

  it('offers a no-JavaScript notice', () => {
    expect(indexHtml).toContain('<noscript>')
    expect(indexHtml).toContain('Для распознавания текста необходимо включить JavaScript')
  })

  it('loads only local resources and no external script, font or CDN', () => {
    expect(indexHtml).toContain('<link rel="icon" href="/favicon.svg" type="image/svg+xml" />')
    expect(indexHtml).not.toContain('href="data:,')
    expect(indexHtml).not.toMatch(/<script[^>]+src="https?:/i)
    expect(indexHtml).not.toMatch(/cdn\.|unpkg\.|cdnjs\.|fonts\.googleapis\.com/i)
    // Absolute URLs are limited to the canonical/Open Graph ones plus the
    // source repository link; the example text may append sentence punctuation.
    const externalUrls = [...indexHtml.matchAll(/https?:\/\/[^"' >]+/g)].map((match) =>
      match[0].replace(/[.,;:»)]+$/, ''),
    )
    for (const url of externalUrls) {
      const allowed = url.startsWith('https://confidentscan.ru/') || url === SOURCE_REPO
      expect(allowed, `unexpected external URL: ${url}`).toBe(true)
    }
  })

  it('links the source repository from the privacy blocks', () => {
    // Every repository link opens the public source in a new, safe tab.
    const repoAnchors = [...indexHtml.matchAll(/<a\b[^>]*href="([^"]*)"[^>]*>/gi)].filter(
      (match) => match[1] === SOURCE_REPO,
    )
    expect(repoAnchors).toHaveLength(2)
    for (const [anchor] of repoAnchors) {
      expect(anchor).toContain('target="_blank"')
      expect(anchor).toContain('rel="noopener noreferrer"')
    }

    // The in-page anchor keeps pointing at the privacy explanation.
    expect(indexHtml).toContain('href="#privacy-processing"')

    // The example request is plain selectable text and keeps the full URL.
    const example = indexHtml.match(/<p class="seo-privacy__example">([\s\S]*?)<\/p>/)?.[1]
    expect(example).toBeDefined()
    expect(example).toContain(`${SOURCE_REPO}.`)
  })

  it('ships the local crawl files and favicon in the public directory', () => {
    for (const file of ['robots.txt', 'sitemap.xml', 'favicon.svg', 'seo-shell.css']) {
      expect(existsSync(repoPath(READER_DIR, 'public', file)), `${file} must exist`).toBe(true)
    }

    const robots = readPublic('robots.txt')
    expect(robots).toContain('User-agent: *')
    expect(robots).toContain('Allow: /')
    expect(robots).toContain(`Sitemap: ${CANONICAL}sitemap.xml`)

    const sitemap = readPublic('sitemap.xml')
    const locations = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1])
    expect(locations).toEqual([CANONICAL])
    expect(sitemap).not.toContain('lastmod')

    expect(readPublic('favicon.svg')).toContain('<svg')
  })

  it('is copied into the build by the public directory contract', () => {
    // The Vite configuration resolves the public directory through the shared
    // application target, so the files above are emitted verbatim next to the
    // bundle instead of being bundled or ignored.
    const viteConfig = readFileSync(repoPath(READER_DIR, 'vite.config.ts'), 'utf8')
    expect(viteConfig).toContain("resolveViteAppPaths('ocr-reader')")
    expect(viteConfig).toContain('publicDir')
    expect(publicDir.endsWith('apps/ocr-reader/public')).toBe(true)
  })
})
