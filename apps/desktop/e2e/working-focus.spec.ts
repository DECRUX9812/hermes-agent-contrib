/**
 * Working focus — the collapse the redesign's chrome does while a turn streams.
 *
 * The stylesheet under test is injected into the real app window (page.addStyleTag), so this
 * measures the shipped selectors against the shipped DOM at the real window size, not a mock.
 * The streaming marker is injected the same way the transcript writes it: a hidden, childless
 * span carrying `data-message-streaming="true"`.
 */

import * as path from 'node:path'

import { type MockBackendFixture, setupMockBackend, waitForAppReady } from './fixtures'
import { expect, test } from './test'

const SHEET = path.resolve(import.meta.dirname, '../src/app/redesign/portal-working-focus.css')

let fixture: MockBackendFixture | null = null

const MARK = '__working_focus_probe'

async function measure(page: import('@playwright/test').Page) {
  return page.evaluate((mark: string) => {
    const pick = (sel: string) => document.querySelector<HTMLElement>(sel)
    const round = (n: number) => Math.round(n * 10) / 10
    const dock = pick(`[data-slot='composer-dock']`)
    const bar = pick(`[data-slot='portal-status-bar']`)
    const modelRow = pick(`[data-slot='composer-model-row']`)
    const surface = pick(`[data-slot='composer-surface']`)

    return {
      mark,
      dock: dock ? round(dock.getBoundingClientRect().height) : null,
      surface: surface ? round(surface.getBoundingClientRect().height) : null,
      modelRow: modelRow ? round(modelRow.getBoundingClientRect().height) : null,
      barOpacity: bar ? Number(getComputedStyle(bar).opacity) : null,
      barTranslate: bar ? getComputedStyle(bar).translate : null,
      surfaceVar: pick(`[data-chat-surface]`)?.style.getPropertyValue('--composer-measured-height') || '',
      streaming: !!document.querySelector(`[data-message-streaming='true']`)
    }
  }, MARK)
}

test.beforeAll(async () => {
  fixture = await setupMockBackend()
  await waitForAppReady(fixture!, 120_000)
  await fixture!.page.addStyleTag({ path: SHEET })
})

test.afterAll(async () => {
  await fixture?.cleanup()
  fixture = null
})

test.describe('working focus', () => {
  test('folds the composer and status bar while streaming, and gives the height back', async () => {
    const page = fixture!.page
    const surface = page.locator('[data-chat-surface]').first()
    await expect(surface).toBeVisible({ timeout: 30_000 })

    const resting = await measure(page)
    await page.screenshot({ path: test.info().outputPath('resting.png') })

    // Same node the transcript mounts: hidden, childless, attribute only.
    await page.evaluate(() => {
      const root = document.querySelector('[data-chat-surface]')
      const marker = document.createElement('span')
      marker.setAttribute('aria-hidden', 'true')
      marker.setAttribute('data-message-streaming', 'true')
      marker.setAttribute('data-slot', 'aui_message-streaming-marker')
      root?.appendChild(marker)
    })
    // The fold is a 260ms tween; wait it out before measuring.
    await page.waitForTimeout(450)
    const folded = await measure(page)
    await page.screenshot({ path: test.info().outputPath('folded.png') })

    await page.evaluate(() => document.querySelector(`[data-message-streaming='true']`)?.remove())
    await page.waitForTimeout(450)
    const restored = await measure(page)
    await page.screenshot({ path: test.info().outputPath('restored.png') })

    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ resting, folded, restored }, null, 2))

    expect(resting.streaming).toBe(false)
    expect(folded.streaming).toBe(true)
    expect(folded.dock!).toBeLessThan(resting.dock! - 40)
    expect(folded.barOpacity!).toBeLessThan(0.05)
    expect(restored.dock!).toBeGreaterThan(folded.dock! + 40)
    expect(restored.barOpacity!).toBeGreaterThan(0.9)
  })
})
