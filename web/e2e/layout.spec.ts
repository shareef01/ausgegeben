import { expect, test } from '@playwright/test';
import { en } from '../src/i18n/en';
import { createVerifiedUser, resetAuthEmulator, resetFirestoreEmulator, signIn } from './helpers';

/**
 * DW-1 — the mobile dock now carries visible labels, and the acceptance criterion "all primary
 * screens work at 320 px" has to be measured, not asserted. These checks are cheap and catch the
 * two failure modes a redesign actually introduces: a horizontal scrollbar, and a touch target
 * that shrank below the platform minimum while gaining text.
 */

const password = 'correct horse battery staple';

/** Widths from the brief; 320 is the narrowest supported phone. */
const MOBILE_WIDTHS = [320, 375, 390, 430] as const;

test.beforeEach(async () => {
  await resetAuthEmulator();
  await resetFirestoreEmulator();
});

async function expectNoHorizontalOverflow(page: import('@playwright/test').Page, width: number) {
  const overflow = await page.evaluate(() => {
    const doc = document.documentElement;
    return { scroll: doc.scrollWidth, client: doc.clientWidth };
  });
  expect(
    overflow.scroll,
    `document scrolls horizontally at ${width}px (scrollWidth ${overflow.scroll} > clientWidth ${overflow.client})`,
  ).toBeLessThanOrEqual(overflow.client + 1);
}

test('mobile dock: labels are visible and nothing overflows at 320-430px', async ({ page }) => {
  await createVerifiedUser('layout-a@example.com', password);
  await page.setViewportSize({ width: MOBILE_WIDTHS[0], height: 720 });
  await signIn(page, 'layout-a@example.com', password);

  for (const width of MOBILE_WIDTHS) {
    await page.setViewportSize({ width, height: 720 });

    const dock = page.locator('.mobile-dock');
    await expect(dock).toBeVisible();
    await expectNoHorizontalOverflow(page, width);

    // Every nav item shows its label, and the label is the accessible name.
    for (const label of [en.navRecord, en.navInsights, en.navSettings]) {
      const item = dock.getByRole('button', { name: label });
      await expect(item).toBeVisible();
      await expect(item.locator('.bottom-nav-pill__label')).toBeVisible();
      const box = await item.boundingBox();
      expect(box, `${label} has no box at ${width}px`).not.toBeNull();
      // 44px is the platform minimum; the label must not have eaten into it.
      expect(box!.width).toBeGreaterThanOrEqual(43);
      expect(box!.height).toBeGreaterThanOrEqual(43);
    }

    // The dock itself stays inside the viewport.
    const dockBox = (await dock.boundingBox())!;
    expect(dockBox.x).toBeGreaterThanOrEqual(0);
    expect(dockBox.x + dockBox.width).toBeLessThanOrEqual(width + 1);

    // ...and its two children must not collide. The overflow check above cannot see this: a
    // widening pill overlapped the FAB once the items gained labels, and the document still did
    // not scroll. Caught by the captured mobile screenshot; now caught here.
    const pillBox = (await dock.locator('.bottom-nav-pill').boundingBox())!;
    const fabBox = (await dock.locator('.fab-add').boundingBox())!;
    expect(
      pillBox.x + pillBox.width,
      `nav pill and FAB overlap at ${width}px (pill ends ${pillBox.x + pillBox.width}, FAB starts ${fabBox.x})`,
    ).toBeLessThanOrEqual(fabBox.x + 1);
    expect(fabBox.x + fabBox.width).toBeLessThanOrEqual(width + 1);

  }
});

test('desktop switches to the header rail and still has no overflow', async ({ page }) => {
  await createVerifiedUser('layout-b@example.com', password);
  await page.setViewportSize({ width: 768, height: 900 });
  await signIn(page, 'layout-b@example.com', password);

  for (const width of [768, 1024, 1440] as const) {
    await page.setViewportSize({ width, height: 900 });
    // WebKit WPE can subtract a classic scrollbar from the media-query width.
    // If it falls below the breakpoint, request the extra gutter explicitly.
    const gutter = await page.evaluate(() => (
      matchMedia('(min-width: 768px)').matches ? 0 : innerWidth - document.documentElement.clientWidth
    ));
    if (gutter > 0) await page.setViewportSize({ width: width + gutter, height: 900 });
    await expect.poll(() => page.evaluate(() => matchMedia('(min-width: 768px)').matches)).toBe(true);

    // The mobile dock is not mounted at all on desktop, so it is neither visible nor tabbable.
    await expect(page.locator('.mobile-dock')).toHaveCount(0);
    const rail = page.getByRole('navigation', { name: en.navMain }).first();
    await expect(rail).toBeVisible();
    await expectNoHorizontalOverflow(page, width);
  }
});
