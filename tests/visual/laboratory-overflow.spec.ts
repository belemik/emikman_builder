import { test, expect } from '@playwright/test';

test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

test('laboratory fits the available document width with a classic scrollbar', async ({ page }) => {
  await page.goto('./?view=laboratory');
  await page.getByRole('button', { name: 'Открыть демоверсию' }).click();
  // Force a 15 px vertical gutter even on Chromium configurations with overlay scrollbars.
  await page.addStyleTag({ content: 'html { overflow-y: scroll } html::-webkit-scrollbar { width: 15px } html::-webkit-scrollbar-thumb { background: #687078 }' });
  await page.evaluate(() => document.fonts.ready);
  const assertWidths = async () => {
    for (const width of [320, 390, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const { clientWidth, scrollWidth } = await page.evaluate(() => {
        const { clientWidth, scrollWidth } = document.documentElement;
        return { clientWidth, scrollWidth };
      });
      expect(clientWidth).toBe(width - 15);
      expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
    }
  };
  await assertWidths();
  await page.getByRole('button', { name: /TextArea.*Добавить на холст/ }).click();
  await page.getByRole('button', { name: /ButtonIcon.*Добавить на холст/ }).click();
  await assertWidths();
  await page.getByRole('button', { name: 'Строгий DS Renderer', exact: true }).click();
  await assertWidths();
  await page.setViewportSize({ width: 320, height: 900 });
  await expect(page.locator('.canvas-paper').getByRole('textbox', { name: 'Описание' })).toHaveCSS('height', '80px');
  await expect(page.locator('.canvas-paper').getByRole('button', { name: 'Дополнительные действия' })).toHaveCSS('width', '44px');
});
