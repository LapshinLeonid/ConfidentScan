// Preflight check for the functional smoke-test environment.
//
// It verifies that the same reproducible environment the post-deploy smoke test
// uses can launch the pinned Chromium build. It runs before the application is
// touched, so a broken browser environment stops the deploy instead of failing
// an already delivered release. It never contacts the deployed application.

import { pathToFileURL } from 'node:url'

/** Launch Chromium, open an empty page and close everything again. */
export async function main() {
  let browser
  try {
    const playwright = await import('playwright-core')
    browser = await playwright.chromium.launch({ headless: true })
    const context = await browser.newContext()
    const page = await context.newPage()
    await page.goto('about:blank')
    await context.close()
    process.stdout.write('[ocr-smoke] preflight ok: chromium launched\n')
    return 0
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error'
    process.stderr.write(`[ocr-smoke] preflight failed: ${reason}\n`)
    return 3
  } finally {
    if (browser !== undefined) {
      await browser.close().catch(() => {})
    }
  }
}

const invokedPath = process.argv[1]
if (invokedPath !== undefined && import.meta.url === pathToFileURL(invokedPath).href) {
  main().then((code) => {
    process.exitCode = code
  })
}
