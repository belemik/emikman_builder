import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
const laboratoryKey = 'wdeaf.demo.emikman_builder.canvas.v2';
async function laboratory(page: Page, mobile = false) {
  if (mobile) await page.getByRole('button', { name: 'Открыть меню' }).click();
  await page.getByRole('button', { name: 'Открыть демонстрационный профиль' }).click();
  await page.getByRole('button', { name: 'Технический раздел', exact: true }).click();
  await page.getByRole('link', { name: 'Открыть лабораторию компонентов' }).click();
  await expect(page.getByRole('heading', { name: 'Экспериментальный холст' })).toBeVisible();
}

test('W03 Pages root opens Workspace after guest entry; laboratory and project Canvas stay separate', async ({ page }) => {
  const api: string[] = []; page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/api/')) api.push(request.url()); });
  await page.goto('./'); await expect(page.getByRole('heading', { name: 'ЗАРЯ Workspace' })).toBeVisible();
  await page.getByRole('button', { name: 'Открыть демоверсию' }).click();
  await expect(page.getByRole('heading', { name: 'Что создадим сегодня?' })).toBeVisible();
  await expect(page.locator('.catalog')).toHaveCount(0); // No laboratory load/save on entering Workspace.
  expect(await page.evaluate(key => localStorage.getItem(key), laboratoryKey)).toBeNull();
  await page.getByRole('button', { name: /^Сайт с нуля/ }).click();
  await page.getByLabel('Название проекта').fill('Сохранить mock при переходе'); await page.getByLabel('Описание задачи').fill('Проверка независимых холстов');
  await page.getByRole('button', { name: 'Открыть демонстрационный проект' }).click();
  await page.getByRole('button', { name: 'Открыть Canvas', exact: true }).click();
  await page.locator('.z-layers').getByRole('button', { name: /Input \/ Email/ }).click();
  const artboard = await page.getByTestId('workspace-artboard').innerText();
  await laboratory(page); await expect(page).toHaveURL(/\/emikman_builder\/\?view=laboratory$/);
  await expect(page.getByRole('button', { name: 'Импорт JSON', exact: true })).toBeVisible();
  const fixture = readFileSync(new URL('../../design-system/examples/renderer.v3.json', import.meta.url));
  await page.locator('input[type=file]').setInputFiles({ name: 'renderer.json', mimeType: 'application/json', buffer: fixture });
  await page.getByRole('button', { name: 'Строгий DS Renderer', exact: true }).click();
  await expect(page.locator('.wdeaf-renderer [data-ds-component]')).toHaveCount(29);
  const stored = await page.evaluate(key => localStorage.getItem(key), laboratoryKey); expect(stored).not.toBeNull();
  await page.getByRole('link', { name: 'Вернуться в Workspace' }).click();
  await expect(page.locator('.z-inspector h3')).toHaveText('Input / Email');
  expect(await page.getByTestId('workspace-artboard').innerText()).toBe(artboard);
  await expect(page.locator('.z-work-title')).toContainText('Сохранить mock при переходе');
  await expect(page.locator('.catalog')).toHaveCount(0);
  expect(await page.evaluate(key => localStorage.getItem(key), laboratoryKey)).toBe(stored);
  await page.goBack(); await expect(page.getByRole('heading', { name: 'Экспериментальный холст' })).toBeVisible();
  await page.goForward(); await expect(page.locator('.z-inspector h3')).toHaveText('Input / Email');
  expect(api).toEqual([]);
});

test('W03 Pages laboratory deep link, reload and unknown route require no server rewrites', async ({ page }) => {
  await page.goto('./?view=laboratory'); await page.getByRole('button', { name: 'Открыть демоверсию' }).click();
  await expect(page.getByRole('heading', { name: 'Экспериментальный холст' })).toBeVisible();
  await page.reload(); await page.getByRole('button', { name: 'Открыть демоверсию' }).click();
  await expect(page.getByRole('heading', { name: 'Экспериментальный холст' })).toBeVisible();
  await page.getByRole('link', { name: 'Вернуться в Workspace' }).click();
  await expect(page.getByRole('heading', { name: 'Что создадим сегодня?' })).toBeVisible();
  await page.goto('./?view=unknown'); await page.getByRole('button', { name: 'Открыть демоверсию' }).click();
  await expect(page.getByRole('heading', { name: 'Раздел не найден' })).toBeVisible();
  await expect(page.locator('.catalog')).toHaveCount(0);
  await page.getByRole('link', { name: 'Открыть Workspace' }).click(); await expect(page.getByRole('heading', { name: 'Что создадим сегодня?' })).toBeVisible();
});

test('W03 mobile technical navigation closes dialogs, returns to Workspace and keeps mock state', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 }); await page.goto('./?demo=workspace');
  await page.getByRole('textbox', { name: 'Запрос', exact: true }).fill('Черновик без перезагрузки');
  await laboratory(page, true);
  await expect(page.getByRole('dialog', { name: 'Технический раздел', exact: true })).not.toBeVisible();
  await page.getByRole('link', { name: 'Вернуться в Workspace' }).click();
  await expect(page.getByRole('textbox', { name: 'Запрос', exact: true })).toHaveValue('Черновик без перезагрузки');
  await expect(page.getByRole('dialog', { name: 'Мобильная навигация' })).not.toBeVisible();
  expect(await page.evaluate(() => document.body.style.overflow)).not.toBe('hidden');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

for (const mobile of [false, true]) test(`W03a ${mobile ? 'Mobile' : 'Desktop'}: end demo from profile without server auth, preserve lab data`, async ({ page }) => {
  if (mobile) await page.setViewportSize({ width: 390, height: 844 });
  const api: string[] = []; page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/api/')) api.push(request.url()); });
  await page.goto('./?demo=workspace');
  await laboratory(page, mobile);
  const lab = await page.evaluate(key => localStorage.getItem(key), laboratoryKey); expect(lab).not.toBeNull();
  await page.getByRole('link', { name: 'Вернуться в Workspace' }).click();
  if (mobile) await page.getByRole('button', { name: 'Открыть меню' }).click();
  await page.getByRole('button', { name: 'Открыть демонстрационный профиль' }).click();
  await expect(page.getByRole('button', { name: 'Выйти', exact: true })).toHaveCount(0);
  await page.keyboard.press('End'); await expect(page.getByRole('button', { name: 'Завершить демо', exact: true })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Публичная демоверсия' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Открыть демоверсию' })).toBeFocused();
  await expect(page.locator('.zarya, .catalog')).toHaveCount(0);
  expect(new URL(page.url()).search).toBe('?view=workspace');
  expect(await page.evaluate(key => localStorage.getItem(key), laboratoryKey)).toBe(lab);
  expect(await page.evaluate(() => document.body.style.overflow)).not.toBe('hidden');
  await page.goBack(); await expect(page.getByRole('heading', { name: 'Публичная демоверсия' })).toBeVisible();
  await page.goForward(); await expect(page.getByRole('heading', { name: 'Публичная демоверсия' })).toBeVisible();
  await page.reload(); await expect(page.getByRole('heading', { name: 'Публичная демоверсия' })).toBeVisible();
  await page.getByRole('button', { name: 'Открыть демоверсию' }).click();
  await expect(page.getByRole('heading', { name: 'Что создадим сегодня?' })).toBeVisible();
  expect(api).toEqual([]);
});

test('Unified chrome keeps the Workspace and Studio controls aligned across modes and widths', async ({ page }, info) => {
  const writes: string[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname.includes('/commands/') && request.method() !== 'GET') writes.push(request.url());
  });
  const shell = page.locator('.zs-shell-header:visible');
  const theme = shell.getByRole('combobox', { name: 'Тема оболочки' });
  const dimensions = () => shell.evaluate(header => {
    const css = getComputedStyle(header);
    return [css.minBlockSize, css.paddingInlineStart, css.columnGap, getComputedStyle(header.querySelector('select')!).minBlockSize];
  });
  const expectFit = () => expect.poll(() => page.evaluate(() => {
    const root = document.documentElement;
    const visibleChrome = [...document.querySelectorAll('.zs-shell-header, .zs-shell-rail')].filter(el => el.getClientRects().length);
    return Math.max(root.scrollWidth - root.clientWidth, ...visibleChrome.map(el => el.scrollWidth - el.clientWidth));
  })).toBeLessThanOrEqual(0);

  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await page.goto('./?demo=workspace');
  for (const width of [1920, 1440, 1024, 801, 800, 799, 768, 390, 320]) {
    const compact = width <= 800;
    await page.setViewportSize({ width, height: 900 });
    await expect(shell).toHaveCount(1);
    const workspace = await dimensions();
    const menu = shell.getByRole('button', { name: compact ? 'Открыть меню' : 'Скрыть меню' });
    await expect(menu).toBeVisible();
    if (compact) {
      await menu.press('Enter');
      const drawer = page.getByRole('dialog', { name: 'Мобильная навигация' });
      await expect(drawer.getByRole('button', { name: 'Закрыть меню' })).toBeFocused();
      await expect(drawer.getByRole('button', { name: 'Главная', exact: true })).toHaveAttribute('aria-current', 'page');
      await page.keyboard.press('Escape');
      await expect(menu).toBeFocused();
      await expect(menu).toHaveCSS('outline-style', 'solid');
    }

    for (const mode of ['light', 'dark', 'system']) {
      const expected = mode === 'system' ? 'dark' : mode;
      await theme.selectOption(mode);
      await expect(page.locator('.zs-platform:visible')).toHaveAttribute('data-zarya-scheme', expected);
      await expectFit();
      if (mode !== 'system') await page.screenshot({ path: info.outputPath(`workspace-${width}-${mode}.png`) });
      await page.getByRole('button', { name: 'Страница события', exact: true }).click();
      await expect(shell).toHaveCount(1);
      expect(await dimensions()).toEqual(workspace);
      await expect(theme).toHaveValue(mode);
      await expect(shell.getByRole('button', { name: 'Preview', exact: true })).toBeVisible();
      await expectFit();
      expect(await shell.evaluate(header => getComputedStyle(header).transitionDuration)).toBe('0s');
      if (mode !== 'system') await page.screenshot({ path: info.outputPath(`editor-${width}-${mode}.png`) });
      await shell.getByRole('button', { name: 'К Workspace' }).click();
      await expect(page.getByRole('button', { name: 'Страница события', exact: true })).toBeFocused();
    }
  }
  expect(writes).toEqual([]);
});

test('Unified chrome keeps focus on its toggle when the mobile drawer becomes a desktop rail', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('./?demo=workspace');
  await page.getByRole('button', { name: 'Открыть меню' }).press('Enter');
  await expect(page.getByRole('dialog', { name: 'Мобильная навигация' })).toBeVisible();
  await page.setViewportSize({ width: 1024, height: 900 });
  await expect(page.getByRole('dialog', { name: 'Мобильная навигация' })).not.toBeVisible();
  await expect(page.getByRole('button', { name: 'Скрыть меню' })).toBeFocused();
  await expect(page.getByRole('complementary', { name: 'Разделы Workspace' })).toBeVisible();
});

for (const desktopWidth of [801, 1024]) test(`Workspace rail hands keyboard focus to the menu at ${desktopWidth} → 800`, async ({ page }) => {
  const requests: string[] = [];
  page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/api/')) requests.push(request.url()); });
  await page.setViewportSize({ width: desktopWidth, height: 900 });
  await page.goto('./?demo=workspace');
  const rail = page.getByRole('complementary', { name: 'Разделы Workspace' });
  await rail.getByRole('button', { name: 'Проекты', exact: true }).focus();
  await page.setViewportSize({ width: 800, height: 900 });
  await expect(rail).toHaveCount(0);
  const menu = page.getByRole('button', { name: 'Открыть меню', exact: true });
  const theme = page.getByRole('combobox', { name: 'Тема оболочки' });
  await expect(menu).toBeFocused();
  await expect(menu).toHaveCSS('outline-style', 'solid');
  await page.keyboard.press('Tab');
  await expect(theme).toBeFocused();
  await page.setViewportSize({ width: desktopWidth, height: 900 });
  await expect(rail).toBeVisible();
  await expect(theme).toBeFocused();
  expect(requests).toEqual([]);
});

test('Studio restores focus from closed mobile Layers to the editor on desktop', async ({ page }) => {
  const requests: string[] = [];
  page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/api/')) requests.push(request.url()); });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('./?demo=workspace');
  await page.getByRole('button', { name: 'Страница события', exact: true }).click();
  const layers = page.getByRole('button', { name: 'Слои', exact: true });
  const heading = page.locator('.ze-identity h1');
  const panel = page.getByRole('dialog', { name: 'Слои' });
  await layers.focus();
  await expect(panel).not.toBeVisible();
  await page.setViewportSize({ width: 1024, height: 900 });
  await expect(layers).toHaveCount(0);
  await expect(heading).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Desktop', exact: true })).toBeFocused();
  await page.setViewportSize({ width: 390, height: 844 });
  await layers.press('Enter');
  const dismiss = panel.getByRole('button', { name: 'На холст' });
  await expect(dismiss).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(dismiss).not.toBeFocused();
  expect(await panel.evaluate(dialog => dialog.contains(document.activeElement))).toBe(true);
  await page.keyboard.press('Tab');
  await expect(dismiss).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(layers).toBeFocused();
  await layers.press('Enter');
  await page.setViewportSize({ width: 1024, height: 900 });
  await expect(panel).not.toBeVisible();
  await expect(heading).toBeFocused();
  expect(requests).toEqual([]);
});

test('Studio transfers desktop Layers and Inspector focus to their mobile controls', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 900 });
  await page.goto('./?demo=workspace');
  await page.getByRole('button', { name: 'Страница события', exact: true }).press('Enter');
  const tree = page.getByRole('navigation', { name: 'Слои страницы' });
  const layers = page.getByRole('button', { name: 'Слои', exact: true });
  const inspector = page.getByRole('button', { name: 'Inspector', exact: true });
  const hero = tree.getByRole('button', { name: 'Hero', exact: true });
  const zoom = page.getByRole('combobox', { name: 'Масштаб' });
  for (const [desktop, mobile] of [[1024, 800], [801, 800], [801, 799]]) {
    await page.setViewportSize({ width: desktop, height: 900 });
    await hero.focus();
    await page.setViewportSize({ width: mobile, height: 900 });
    await expect(tree).toHaveCount(0);
    await expect(layers, `Active after resize: ${await page.evaluate(() => document.activeElement?.tagName)}`).toBeFocused();
    await expect(layers).toHaveCSS('outline-style', 'solid');
    await page.keyboard.press('Tab');
    await expect(inspector).toBeFocused();
    await zoom.focus();
    await page.setViewportSize({ width: desktop, height: 900 });
    await expect(hero).toBeVisible();
    await expect(zoom).toBeFocused();
  }
  await hero.press('Enter');
  const field = page.getByRole('complementary', { name: 'Inspector WebPage' }).getByLabel(/^Заголовок/);
  await field.fill('Черновик фокуса');
  await page.setViewportSize({ width: 800, height: 900 });
  await expect(inspector).toBeFocused();
  await inspector.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Inspector' });
  await expect(dialog.getByLabel(/^Заголовок/)).toHaveValue('Черновик фокуса');
  await page.keyboard.press('Escape');
  await expect(inspector).toBeFocused();
  await inspector.press('Enter');
  await page.setViewportSize({ width: 1024, height: 900 });
  await expect(dialog).not.toBeVisible();
  await expect(page.locator('.ze-identity h1')).toBeFocused();
  await expect(field).toHaveValue('Черновик фокуса');
});

test('Settings keeps focus after mobile navigation hands off its dialog across resize', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto('./?demo=workspace');
  await page.getByRole('button', { name: 'Открыть меню' }).press('Enter');
  const drawer = page.getByRole('dialog', { name: 'Мобильная навигация' });
  await drawer.getByRole('button', { name: 'Открыть демонстрационный профиль' }).press('Enter');
  await drawer.getByRole('button', { name: 'Настройки', exact: true }).press('Enter');
  const settings = page.getByRole('dialog', { name: 'Настройки', exact: true });
  const close = settings.getByRole('button', { name: 'Закрыть: Настройки' });
  await expect(drawer).not.toBeVisible();
  await expect(close).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  const system = settings.getByRole('button', { name: 'Системная', exact: true });
  await expect(system).toBeFocused();
  for (const width of [1024, 800, 801]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(system).toBeFocused();
  }
  await page.keyboard.press('Tab');
  await expect(close).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(settings).not.toBeVisible();
  await expect(page.getByRole('button', { name: 'Скрыть меню' })).toBeFocused();
  expect(await page.evaluate(() => document.body.style.overflow)).not.toBe('hidden');
});
