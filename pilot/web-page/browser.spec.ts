import { createHash, randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { UsageLedger } from '../../server/ai/usage-ledger';
import { createFakeBudgetProvider } from '../../server/ai/fake-provider';
import { createPilotHeadingProposal, parseHeadingProposal, syntheticHeading } from '../../server/ai/pilot-heading';
import { startCTestHttp, type CWebAsset } from '../../server/projects/c-test-http';
import { CTestSessions } from '../../server/projects/c-test-sessions';
import { WEB_PAGE_WORKSPACE_HTTP_SCOPE } from '../../server/projects/c-test-web-page-policy';
import { expect, test, type Locator, type Page, type Request, type TestInfo } from '@playwright/test';
import { createBrowserAccess } from './browser-access';
import { createDevPasswordGate, provisionDevPassword } from './dev-password';
import { HEADING_APPLY, HEADING_APPLY_PROFILE, HEADING_BUDGET_PROFILE, HEADING_BUDGET_STATUS_PROFILE, HEADING_BUDGET_STATUS_ROUTE, HEADING_PROPOSAL_PROFILE, HEADING_PROPOSAL_ROUTE } from '../../src/projects/heading-proposal.dto';
import { WEB_PAGE_COMMAND_VERSION, WEB_PAGE_WORKSPACE_COMMAND_VERSION } from '../../src/projects/web-page-repository.dto';

type Info = { url: string; credentials: string; state: string; pid: number };
type Instance = { info: Info; close: () => Promise<void> };
const program = fileURLToPath(new URL('./start.ts', import.meta.url));
const fixturePassword = 'synthetic-owner-test-passphrase';

async function start(children: Instance[], args: readonly string[] = [], verifierHome?: string, clockFile?: string): Promise<Instance> {
  // Use only a synthetic verifier in browser tests, even when the host has a configured password.
  const fixtureHome = verifierHome ?? mkdtempSync(join(realpathSync(tmpdir()), 'zarya-dev-auth-browser-'));
  if (!verifierHome) {
    try {
      await provisionDevPassword(join(fixtureHome, '.zarya-local-dev', 'owner-argon2id-v1.json'), Buffer.from(fixturePassword));
    } catch (error) {
      rmSync(fixtureHome, { recursive: true });
      throw error;
    }
  }
  const fixtureBootstrap = `
    import os from 'node:os';
    import { syncBuiltinESMExports } from 'node:module';
    os.homedir = () => ${JSON.stringify(fixtureHome)};
    syncBuiltinESMExports();
    ${clockFile ? `const { readFileSync } = await import('node:fs');
      const now = Date.now; Date.now = () => now() + Number(readFileSync(${JSON.stringify(clockFile)}, 'utf8'));` : ''}
  `;
  const bootstrapArgs = ['--import', 'data:text/javascript,' + encodeURIComponent(fixtureBootstrap)];
  const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', ...bootstrapArgs, program, '--dev-password', ...args],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stderr!.setEncoding('utf8').on('data', value => { stderr += value; });
  const closed = new Promise<void>(resolve => { child.once('close', () => resolve()); });
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 2500);
    try { await closed; }
    finally {
      clearTimeout(timer);
      if (!verifierHome) rmSync(fixtureHome, { recursive: true, force: true });
    }
  };
  try {
    const info = await new Promise<Info>((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Pilot did not start. ' + stderr)), 5000);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      void closed.then(() => { clearTimeout(timer); reject(Error('Pilot stopped. ' + stderr)); });
      child.stdout!.setEncoding('utf8').on('data', value => {
        stdout += value;
        if (!stdout.includes('\n')) return;
        clearTimeout(timer);
        try { resolve(JSON.parse(stdout.split('\n')[0])); }
        catch { reject(Error('Missing pilot start metadata')); }
      });
    });
    const instance = { info, close: stop };
    children.push(instance);
    return instance;
  } catch (error) { await stop(); throw error; }
}

async function cleanup(children: Instance[]) {
  await Promise.all(children.map(child => child.close()));
  const directories = new Set<string>();
  for (const child of children) {
    directories.add(dirname(child.info.credentials));
    directories.add(dirname(child.info.state));
    const state: { main: string; ledger: string } = JSON.parse(readFileSync(child.info.state, 'utf8'));
    directories.add(state.main);
    directories.add(state.ledger);
  }
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
}

async function enterSecret(field: Locator, token: string) {
  // Avoid Playwright fill call logs containing a synthetic bearer on test failure.
  await field.evaluate((element, value) => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (!(element instanceof HTMLInputElement) || element.type !== 'password' || !set) throw Error('Missing password field');
    set.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  }, token);
}

async function submitPassword(page: Page, action: string, value = fixturePassword) {
  const field = page.getByLabel('Пароль', { exact: true });
  await enterSecret(field, value);
  await page.getByRole('button', { name: action, exact: true }).press('Enter');
}

async function supplyForeignSession(page: Page, pilot: Instance) {
  // The password belongs to the owner. Exercise foreign ownership with the
  // real backend's service-only claim route without putting it in the UI.
  const { foreignCode } = JSON.parse(readFileSync(pilot.info.credentials, 'utf8'));
  await page.route('**/session/dev-password', async route => {
    const response = await route.fetch({
      url: route.request().url().replace(/dev-password$/, 'claim'),
      postData: foreignCode,
    });
    await route.fulfill({ response });
  }, { times: 1 });
}

async function enter(page: Page, pilot: Instance, role: 'ownerCode' | 'foreignCode' = 'ownerCode') {
  await page.goto(pilot.info.url);
  if (role === 'foreignCode') await supplyForeignSession(page, pilot);
  await submitPassword(page, 'Войти');
}

async function reauthorize(page: Page, pilot: Instance, role: 'ownerCode' | 'foreignCode' = 'ownerCode') {
  if (role === 'foreignCode') await supplyForeignSession(page, pilot);
  await submitPassword(page, 'Обновить сессию');
}

async function expiredPilot(args: readonly string[] = []) {
  const children: Instance[] = [];
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'zarya-pilot-clock-'));
  const file = join(directory, 'offset');
  writeFileSync(file, '0');
  try {
    const instance = await start(children, args, undefined, file);
    return {
      instance,
      advanceTo(offsetMs: number) { writeFileSync(file, String(offsetMs)); },
      async expire() {
        const first = readFileSync(instance.info.credentials, 'utf8');
        writeFileSync(file, '901000');
        process.kill(instance.info.pid, 'SIGUSR2');
        await expect.poll(() => readFileSync(instance.info.credentials, 'utf8') !== first).toBe(true);
      },
      async close() { try { await cleanup(children); } finally { rmSync(directory, { recursive: true, force: true }); } },
    };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

async function create(page: Page) {
  await page.getByRole('button', { name: 'Создать проект сайта' }).click();
  const docs = page.getByRole('region', { name: 'Мои документы' });
  await docs.getByRole('button', { name: 'День открытых мастерских', exact: true }).press('Enter');
  await expect(page.getByTestId('pilot-revision')).not.toBeEmpty();
}

async function edit(page: Page, heading: string, text = 'Описание · é · 🌅') {
  const compact = (page.viewportSize()?.width ?? 1280) <= 800;
  if (compact) await page.getByRole('button', { name: 'Слои', exact: true }).press('Enter');
  await page.getByRole('navigation', { name: 'Слои страницы' }).getByRole('button', { name: 'Hero', exact: true }).press('Enter');
  const inspector = compact ? page.getByRole('dialog', { name: 'Inspector' }) : page.getByRole('complementary', { name: 'Inspector WebPage' });
  await inspector.getByLabel(/^Заголовок/).fill(heading);
  await inspector.getByLabel(/^Основной текст/).fill(text);
  await inspector.getByRole('button', { name: 'Применить', exact: true }).press('Enter');
  if (compact) await page.keyboard.press('Escape');
}

function pinned(result: { contract: string; validator: string; renderer: string; assetCatalog: string }) {
  const { contract, validator, renderer, assetCatalog } = result;
  return { contract, validator, renderer, assetCatalog };
}

async function evidence(page: Page, info: TestInfo, name: string) {
  await page.screenshot({ path: info.outputPath(name + '.png'), fullPage: true });
}

test('browser edits, saves and reopens the same revision on a restarted process', async ({ browser, page }, info) => {
  const children: Instance[] = [];
  try {
    const first = await start(children);
    const unexpected: string[] = [];
    page.on('request', req => {
      const url = new URL(req.url());
      if (url.origin !== first.info.url || req.method() === 'POST' && !url.pathname.startsWith('/c-test/web-page/v2/')) {
        unexpected.push(req.method() + ' ' + url.pathname);
      }
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await enter(page, first);
    const myDocs = page.getByRole('region', { name: 'Мои документы' });
    await expect(myDocs.getByText('У вас пока нет документов.')).toBeVisible();
    const createReceipt = page.waitForResponse(r => r.url().endsWith('/commands/create-web-page-project-v1'));
    await create(page);
    const initialContext = pinned((await (await createReceipt).json()).result.receipt.document);
    expect(initialContext.contract).toBe('0.1');
    const oldId = (await page.getByTestId('pilot-revision').textContent())!;
    await page.getByRole('navigation', { name: 'Слои страницы' }).getByRole('button', { name: 'Hero', exact: true }).press('Enter');
    await page.getByLabel(/^Заголовок/).fill('Неприменённый заголовок');
    await expect(page.getByTestId('storage-status')).toHaveText('Черновик');
    await page.getByRole('button', { name: 'Отменить', exact: true }).press('Enter');
    await expect(page.getByLabel(/^Заголовок/)).toHaveValue('День открытых мастерских');
    await edit(page, '');
    await expect(page.getByRole('alert')).toContainText('/hero/heading');
    await expect(page.getByRole('button', { name: 'Сохранить', exact: true })).toBeDisabled();
    await edit(page, 'Подтверждённый Hero');
    await page.getByRole('button', { name: 'Preview', exact: true }).press('Enter');
    for (const device of ['Tablet', 'Mobile', 'Desktop']) {
      await page.getByRole('button', { name: device, exact: true }).press('Enter');
      await expect(page.getByRole('region', { name: 'Preview WebPage' }).locator('[data-viewport]')).toHaveAttribute('data-viewport', device);
    }
    const saveReceipt = page.waitForResponse(r => r.url().endsWith('/commands/save-web-page-v1'));
    await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
    const savedResponse = await saveReceipt;
    const savedBytes = Buffer.from(JSON.parse(savedResponse.request().postData()!).payload, 'utf8');
    expect(pinned((await savedResponse.json()).result.receipt.document)).toEqual(initialContext);
    await expect(page.getByTestId('storage-status')).toHaveText('Сохранено');
    await expect(page.getByTestId('pilot-revision')).not.toHaveText(oldId);
    const id = (await page.getByTestId('pilot-revision').textContent())!;
    const digest = (await page.getByTestId('pilot-digest').textContent())!;
    await evidence(page, info, 'saved-desktop');
    expect(unexpected).toEqual([]);
    expect(await page.evaluate(() => ({
      keys: Object.keys(localStorage).filter(key => key !== 'zarya-workspace-theme'), session: sessionStorage.length,
    }))).toEqual({ keys: [], session: 0 });
    await page.close();
    await first.close();

    const restarted = await start(children, ['--resume', first.info.state]);
    const mobile = await browser.newPage({ viewport: { width: 320, height: 900 } });
    await enter(mobile, restarted);
    const ownedDocuments = mobile.getByRole('region', { name: 'Мои документы' });
    await expect(ownedDocuments.getByRole('button', { name: 'Подтверждённый Hero' })).toBeVisible();
    await evidence(mobile, info, 'workspace-after-restart');
    const readResponse = mobile.waitForResponse(r => r.url().endsWith('/commands/read-web-page-v1'));
    await ownedDocuments.getByRole('button', { name: 'Подтверждённый Hero' }).click();
    await expect(mobile.getByTestId('pilot-revision')).toHaveText(id);
    await expect(mobile.getByTestId('pilot-digest')).toHaveText(digest);
    const reopened = (await (await readResponse).json()).result.document;
    expect(pinned(reopened)).toEqual(initialContext);
    expect(Buffer.from(reopened.payload, 'base64')).toEqual(savedBytes);
    expect(createHash('sha256').update(savedBytes).digest('hex')).toBe(digest);
    await mobile.getByRole('button', { name: 'Preview', exact: true }).press('Enter');
    const preview = mobile.getByRole('region', { name: 'Preview WebPage' });
    await expect(preview.getByRole('heading', { name: 'Подтверждённый Hero' })).toBeVisible();
    await expect(preview.getByText('Описание · e\u0301 · 🌅')).toBeVisible();
    expect(await mobile.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
    await evidence(mobile, info, 'reopened-mobile');
    await mobile.getByRole('button', { name: 'В редактор' }).press('Enter');
    await edit(mobile, 'Продолжение после открытия');
    await mobile.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect(mobile.getByTestId('storage-status')).toHaveText('Сохранено');
    await expect(mobile.getByTestId('pilot-revision')).not.toHaveText(id);
    await expect(mobile.getByTestId('pilot-digest')).not.toHaveText(digest);
    const foreign = await browser.newPage();
    await enter(foreign, restarted, 'foreignCode');
    const foreignList = foreign.getByRole('region', { name: 'Мои документы' });
    await expect(foreignList.getByText('У вас пока нет документов.')).toBeVisible();
    await expect(foreignList.getByRole('button', { name: 'Продолжение после открытия' })).toHaveCount(0);
    await foreign.close(); await mobile.close();
  } finally { await cleanup(children); }
});

test('browser preserves CAS conflict edits and saves only after manual transfer to the latest revision', async ({ browser, page }) => {
  const children: Instance[] = [];
  try {
    const h = await start(children);
    await enter(page, h); await create(page);
    const path = h.info.credentials;
    const previousFile = readFileSync(path, 'utf8');
    process.kill(h.info.pid, 'SIGUSR2');
    await expect.poll(() => readFileSync(path, 'utf8') !== previousFile).toBe(true);
    const second = await browser.newPage();
    await second.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await enter(second, h);
    await second.getByRole('region', { name: 'Мои документы' }).getByRole('button', { name: 'День открытых мастерских' }).press('Enter');
    await expect(second.getByTestId('pilot-revision')).not.toBeEmpty();
    let writes = 0;
    second.on('request', request => {
      if (request.url().endsWith('/commands/save-web-page-v1')) writes++;
    });
    await edit(page, 'Первое сохранение', 'Текст победившей вкладки');
    const winnerResponse = page.waitForResponse(response => response.url().endsWith('/commands/save-web-page-v1'));
    await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
    const winner = (await (await winnerResponse).json()).result.receipt;
    await expect(page.getByTestId('storage-status')).toHaveText('Сохранено');
    await edit(second, 'Мой конфликтующий заголовок', 'Мой конфликтующий текст');
    await second.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect(second.getByTestId('storage-status')).toContainText('Конфликт ревизий');
    await expect(second.getByRole('button', { name: 'Сохранить', exact: true })).toBeDisabled();

    const heading = second.getByRole('complementary', { name: 'Inspector WebPage' }).getByLabel(/^Заголовок/);
    await expect(heading).toHaveValue('Мой конфликтующий заголовок');
    await heading.fill('Мой новый неприменённый заголовок');
    const recovery = second.getByRole('region', { name: 'Восстановление после конфликта' });
    await expect(recovery).toContainText('Ваши правки сохранены в текущей вкладке');
    await recovery.getByText('Как продолжить работу', { exact: true }).press('Enter');
    const myDocuments = recovery.getByRole('button', { name: 'Перейти в «Мои документы»' });
    await myDocuments.press('Enter');
    const leave = second.getByRole('dialog', { name: 'Выйти в Мои документы?' });
    await expect(leave.getByRole('button', { name: 'Вернуться к редактированию' })).toBeFocused();
    await leave.getByRole('button', { name: 'Вернуться к редактированию' }).press('Enter');
    await expect(myDocuments).toBeFocused();
    await expect(heading).toHaveValue('Мой новый неприменённый заголовок');
    expect(writes).toBe(1);

    await second.bringToFront();
    await second.evaluate(() => {
      Object.defineProperty(navigator.clipboard, 'writeText', {
        configurable: true, value: () => Promise.reject(new DOMException('Denied', 'NotAllowedError')),
      });
    });
    await recovery.getByRole('button', { name: 'Скопировать все правки' }).press('Enter');
    await expect(recovery.getByText('Не удалось скопировать.', { exact: false })).toBeVisible();
    await expect(recovery.getByText('Скопировано в буфер обмена.', { exact: false })).toHaveCount(0);
    const fallback = recovery.getByLabel('Правки для ручного копирования', { exact: true });
    await expect(fallback).toBeFocused();
    const expectedCopy = [{
      title: 'День открытых мастерских', documentId: winner.document.documentId,
      hero: { heading: 'Мой новый неприменённый заголовок', body: 'Мой конфликтующий текст' },
    }];
    await expect(fallback).toHaveValue(JSON.stringify(expectedCopy, null, 2));
    expect(await fallback.evaluate((field: HTMLTextAreaElement) => field.selectionEnd - field.selectionStart))
      .toBe(JSON.stringify(expectedCopy, null, 2).length);
    await second.evaluate(() => Reflect.deleteProperty(navigator.clipboard, 'writeText'));
    await recovery.getByRole('button', { name: 'Скопировать все правки' }).press('Enter');
    await expect(recovery.getByRole('status')).toHaveText('Скопировано в буфер обмена. Количество страниц — 1.');

    await myDocuments.press('Enter');
    await leave.getByRole('button', { name: 'Выйти и удалить черновики' }).press('Enter');
    await second.getByRole('region', { name: 'Мои документы' }).getByRole('button', { name: 'Первое сохранение' }).press('Enter');
    await expect(second.getByTestId('pilot-revision')).toHaveText(winner.document.revisionId);
    await expect(second.getByRole('region', { name: 'Canvas WebPage' })).toContainText('Текст победившей вкладки');
    const copied = JSON.parse(await second.evaluate(() => navigator.clipboard.readText()));
    expect(copied).toEqual(expectedCopy);
    await edit(second, copied[0].hero.heading, copied[0].hero.body);
    expect(writes).toBe(1);
    const response = second.waitForResponse(r => r.url().endsWith('/commands/save-web-page-v1'));
    await second.getByRole('button', { name: 'Сохранить', exact: true }).press('Enter');
    const { receipt } = (await (await response).json()).result;
    expect(receipt.parentRevisionId).toBe(winner.revision.id);
    expect(receipt.document.revisionId).not.toBe(winner.document.revisionId);
    await expect(second.getByTestId('storage-status')).toHaveText('Сохранено');
    await expect(second.getByTestId('pilot-revision')).toHaveText(receipt.document.revisionId);
    expect(writes).toBe(2);
    await second.close();
  } finally { await cleanup(children); }
});

test('the password-only form supports reveal, Enter and accessible validation in both flows', async ({ page }) => {
  const children: Instance[] = [];
  try {
    const h = await start(children);
    let attempts = 0;
    page.on('request', request => { if (request.url().endsWith('/session/dev-password')) attempts++; });
    await page.goto(h.info.url);
    const field = page.getByLabel('Пароль', { exact: true });
    const feedback = page.getByRole('alert').filter({ hasText: 'Вставьте пароль целиком' });
    await expect(page.getByRole('button', { name: 'Войти', exact: true })).toBeVisible();
    await expect(page.getByText(/одноразовый код/i)).toHaveCount(0);
    async function rejectInvalid(expectedAttempts: number) {
      await enterSecret(field, 'корот');
      await field.press('Enter');
      await expect(feedback).toBeVisible();
      await expect(field).toBeFocused();
      await expect(field).toHaveAttribute('aria-invalid', 'true');
      await expect(field).toHaveAccessibleDescription(/Вставьте пароль целиком.*12–256 байт UTF-8/);
      expect(attempts).toBe(expectedAttempts);
    }
    await rejectInvalid(0);
    await enterSecret(field, fixturePassword);
    await expect(feedback).toHaveCount(0);
    await page.getByRole('button', { name: 'Показать пароль' }).press('Enter');
    await expect(field).toHaveAttribute('type', 'text');
    await page.getByRole('button', { name: 'Скрыть пароль' }).press('Enter');
    await expect(field).toHaveAttribute('type', 'password');

    let release = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/session/dev-password', async route => {
      await gate;
      await route.continue();
    }, { times: 1 });
    try {
      await field.press('Enter');
      await expect(page.getByRole('status').filter({ hasText: 'Проверяем пароль' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Войти', exact: true })).toBeDisabled();
    } finally { release(); }
    await create(page);

    await page.getByText('Повторная авторизация', { exact: true }).press('Enter');
    await expect(page.getByText(/одноразовый код/i)).toHaveCount(0);
    await rejectInvalid(1);
    await enterSecret(field, fixturePassword);
    await expect(feedback).toHaveCount(0);
    await expect(field).not.toHaveAttribute('aria-invalid');
    await field.press('Enter');
    await expect(page.getByText('Сессия обновлена для владельца этой ревизии.')).toBeVisible();
    expect(attempts).toBe(2);
  } finally { await cleanup(children); }
});

test('the password form reports wrong credentials and temporary rate limiting', async ({ page }, info) => {
  const children: Instance[] = [];
  try {
    const h = await start(children);
    await page.goto(h.info.url);
    const field = page.getByLabel('Пароль', { exact: true });
    const alert = page.locator('.live-access [role=alert]');
    await enterSecret(field, 'synthetic-wrong-test-passphrase');
    await field.press('Enter');
    await expect(alert).toHaveText(/парол/i);
    await evidence(page, info, 'login-wrong-password');
    await expect(field).toBeFocused();
    for (let attempt = 0; attempt < 5; attempt++) {
      if (attempt > 0) await submitPassword(page, 'Войти', 'synthetic-wrong-test-passphrase');
      await expect(alert).toHaveText('Пароль не подошёл. Введите его ещё раз.');
      await expect(field).toHaveAccessibleDescription('Пароль не подошёл. Введите его ещё раз.');
      await expect(field).toHaveAttribute('aria-invalid', 'true');
      await expect(field).toBeFocused();
      await expect(field).toHaveValue('');
      await expect(field).toHaveAttribute('type', 'password');
    }
    await submitPassword(page, 'Войти');
    await expect(field).toHaveAccessibleDescription('Слишком много попыток. Повторите через минуту.');
    await expect(field).not.toHaveAttribute('aria-invalid');
    await expect(field).toBeFocused();
    await expect(page.getByRole('region', { name: 'Мои документы' })).toHaveCount(0);
  } finally { await cleanup(children); }
});

test('password transport failure informs the user without marking the password invalid or stealing focus', async ({ page }) => {
  const children: Instance[] = [];
  try {
    const h = await start(children);
    await page.goto(h.info.url);
    const field = page.getByLabel('Пароль', { exact: true });
    const theme = page.getByLabel('Тема оболочки');
    let complete = () => {};
    const pending = new Promise<void>(resolve => { complete = resolve; });
    await page.route('**/session/dev-password', async route => {
      await pending;
      await route.abort('internetdisconnected');
    }, { times: 1 });
    try {
      await enterSecret(field, fixturePassword);
      await field.press('Enter');
      await expect(page.getByRole('button', { name: 'Войти', exact: true })).toBeDisabled();
      await theme.focus();
    } finally { complete(); }
    await expect(field).toHaveAccessibleDescription('Не удалось связаться с сервером. Проверьте соединение и повторите попытку.');
    await expect(field).not.toHaveAttribute('aria-invalid');
    await expect(field).toHaveValue('');
    await expect(theme).toBeFocused();

    await page.route('**/session/dev-password', route => route.abort('internetdisconnected'), { times: 1 });
    await enterSecret(field, fixturePassword);
    await field.press('Enter');
    await expect(field).toHaveAccessibleDescription(/Не удалось связаться с сервером/);
    await expect(field).toBeFocused();

    await submitPassword(page, 'Войти');
    await expect(page.getByRole('region', { name: 'Мои документы' })).toBeVisible();
  } finally { await cleanup(children); }
});

test('password input and paste use the 12–256 UTF-8 byte limits without truncating input', async ({ page }) => {
  const children: Instance[] = [];
  try {
    const h = await start(children);
    let requests = 0;
    page.on('request', req => { if (req.url().endsWith('/session/dev-password')) requests++; });
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: h.info.url });
    await page.goto(h.info.url);
    const field = page.getByLabel('Пароль', { exact: true });
    async function paste(value: string) {
      await page.evaluate(value => navigator.clipboard.writeText(value), value);
      await field.focus();
      await page.keyboard.press('ControlOrMeta+a');
      await page.keyboard.press('ControlOrMeta+v');
      await expect(field).toHaveValue(value);
    }
    const lengthHint = /Вставьте пароль целиком.*12–256 байт UTF-8/;
    await field.pressSequentially('a'.repeat(11));
    await field.press('Enter');
    await expect(field).toHaveAccessibleDescription(lengthHint);
    await expect(field).toHaveValue('a'.repeat(11));
    expect(requests).toBe(0);

    for (const [i, value] of ['a'.repeat(12), 'ё'.repeat(6), '😀'.repeat(64)].entries()) {
      await paste(value);
      const response = page.waitForResponse(res => res.url().endsWith('/session/dev-password'));
      await field.press('Enter');
      expect((await response).status()).toBe(401);
      await expect(field).toHaveAccessibleDescription(/Пароль не подошёл/);
      expect(requests).toBe(i + 1);
    }
    for (const value of ['a'.repeat(257), '😀'.repeat(64) + 'я']) {
      await paste(value);
      await field.press('Enter');
      await expect(field).toHaveAccessibleDescription(lengthHint);
      await expect(field).toHaveValue(value);
      expect(requests).toBe(3);
    }
  } finally { await cleanup(children); }
});

for (const width of [320, 390, 768, 1440]) {
  test('login error retains visible keyboard focus across themes at ' + width + ' px', async ({ page }, info) => {
    const children: Instance[] = [];
    try {
      const h = await start(children);
      await page.setViewportSize({ width, height: 900 });
      await page.goto(h.info.url);
      const field = page.getByLabel('Пароль', { exact: true });
      const theme = page.getByLabel('Тема оболочки');
      const shell = page.locator('.zs-platform');
      const modes = [{ mode: 'light', scheme: 'light' }, { mode: 'dark', scheme: 'dark' },
        { mode: 'system', scheme: 'light' }, { mode: 'system', scheme: 'dark' }] as const;
      for (const { mode, scheme } of modes) {
        await page.emulateMedia({ colorScheme: scheme });
        await theme.selectOption(mode);
        await expect(shell).toHaveAttribute('data-zarya-scheme', scheme);
        await enterSecret(field, 'synthetic-wrong-test-passphrase');
        await field.press('Enter');
        await expect(field).toHaveAccessibleDescription(/Пароль не подошёл/);
        await expect(field).toBeFocused();
        await expect(field).toHaveCSS('outline-style', 'solid');
        expect(await field.evaluate(input => getComputedStyle(input).borderColor !== getComputedStyle(input).outlineColor)).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
        if (mode !== 'system' && (width === 320 || width === 1440)) await evidence(page, info, 'login-' + mode);
        await page.keyboard.press('Tab');
        await expect(page.getByRole('button', { name: 'Показать пароль' })).toBeFocused();
        await page.keyboard.press('Shift+Tab');
        await expect(field).toBeFocused();
      }
    } finally { await cleanup(children); }
  });
}

test('browser reauthenticates the owner after restart, then recovers the original receipt', async ({ page }) => {
  const children: Instance[] = [];
  try {
    const h = await start(children, ['--test-drop-edit']);
    await enter(page, h); await create(page);
    const previous = (await page.getByTestId('pilot-revision').textContent())!;
    await edit(page, 'Hero после потери ответа');
    await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect(page.getByTestId('storage-status')).toContainText('Исход сохранения неизвестен');
    await expect(page.getByLabel(/^Заголовок/)).toHaveValue('Hero после потери ответа');
    await h.close();
    const restarted = await start(children, ['--resume', h.info.state, '--port', new URL(h.info.url).port]);
    expect(restarted.info.url).toBe(h.info.url);
    await page.getByRole('button', { name: 'Проверить receipt' }).click();
    await expect(page.getByTestId('storage-status')).toContainText('Исход сохранения неизвестен');
    await page.getByText('Повторная авторизация', { exact: true }).click();
    await reauthorize(page, restarted, 'foreignCode');
    await expect(page.getByText('Сессию для этой ревизии подтвердить не удалось.')).toBeVisible();
    await expect(page.getByLabel(/^Заголовок/)).toHaveValue('Hero после потери ответа');
    await reauthorize(page, restarted, 'ownerCode');
    await expect(page.getByText('Сессия обновлена для владельца этой ревизии.')).toBeVisible();
    await expect(page.getByTestId('pilot-revision')).toHaveText(previous);
    await page.getByLabel(/^Заголовок/).fill('Новый черновик перед сверкой');
    await page.getByRole('button', { name: 'Проверить receipt' }).click();
    await expect(page.getByTestId('storage-status')).toHaveText('Изменено · предыдущая ревизия подтверждена по receipt');
    await expect(page.getByTestId('pilot-revision')).not.toHaveText(previous);
    await expect(page.getByLabel(/^Заголовок/)).toHaveValue('Новый черновик перед сверкой');
    await expect(page.getByRole('button', { name: 'Сохранить', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: 'Применить', exact: true }).press('Enter');
    await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect(page.getByTestId('storage-status')).toHaveText('Сохранено');
  } finally { await cleanup(children); }
});


test('an interrupted network request preserves the draft and never repeats Save automatically', async ({ page }) => {
  const children: Instance[] = [];
  try {
    const h = await start(children);
    await enter(page, h);
    await create(page);
    const revision = (await page.getByTestId('pilot-revision').textContent())!;
    let writes = 0;
    await page.route('**/commands/save-web-page-v1', async route => { writes++; await route.abort('failed'); });
    await edit(page, 'Черновик при сетевой ошибке');
    await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect(page.getByTestId('storage-status')).toContainText('Исход сохранения неизвестен');
    await expect(page.getByRole('button', { name: 'Сохранить', exact: true })).toBeDisabled();
    await expect(page.getByLabel(/^Заголовок/)).toHaveValue('Черновик при сетевой ошибке');
    await expect(page.getByTestId('pilot-revision')).toHaveText(revision);
    const statusResponse = page.waitForResponse(response => response.url().endsWith('/status/save-web-page-v1'));
    await page.getByRole('button', { name: 'Проверить receipt' }).click();
    expect((await statusResponse).status()).toBe(503);
    await expect(page.getByTestId('storage-status')).toContainText('Исход сохранения неизвестен');
    await expect(page.getByTestId('pilot-revision')).toHaveText(revision);
    expect(writes).toBe(1);
  } finally { await cleanup(children); }
});

test('expired editor session resumes without losing applied work or newer Inspector input', async ({ page }) => {
  const pilot = await expiredPilot();
  try {
    await enter(page, pilot.instance);
    await create(page);
    await edit(page, 'Применено до истечения');
    const revision = (await page.getByTestId('pilot-revision').textContent())!;
    const save = page.getByRole('button', { name: 'Сохранить', exact: true });
    const writes: string[] = [];
    page.on('request', request => {
      if (request.url().endsWith('/commands/save-web-page-v1')) writes.push(request.postData()!);
    });
    await pilot.expire();
    const failed = page.waitForResponse(response => response.url().endsWith('/commands/save-web-page-v1'));
    await save.click();
    expect((await failed).status()).toBe(401);
    await expect(save).toBeDisabled();
    await expect(page.getByTestId('pilot-revision')).toHaveText(revision);
    const title = page.getByLabel(/^Заголовок/), body = page.getByLabel(/^Основной текст/);
    await body.fill('Невнесённый текст после окончания сессии');
    await page.getByText('Повторная авторизация', { exact: true }).click();
    const password = page.getByLabel('Пароль', { exact: true });
    await submitPassword(page, 'Обновить сессию', 'synthetic-wrong-test-passphrase');
    await expect(password).toHaveAccessibleDescription(/Пароль не подошёл/);
    await expect(password).toHaveAttribute('aria-invalid', 'true');
    await expect(password).toBeFocused();
    await reauthorize(page, pilot.instance, 'foreignCode');
    await expect(page.getByText('Сессию для этой ревизии подтвердить не удалось.')).toBeVisible();
    await expect(password).not.toHaveAttribute('aria-invalid');
    await reauthorize(page, pilot.instance, 'ownerCode');
    await expect(page.getByText('Сессия обновлена для владельца этой ревизии.')).toBeVisible();
    await expect(title).toHaveValue('Применено до истечения');
    await expect(body).toHaveValue('Невнесённый текст после окончания сессии');
    expect(writes).toHaveLength(1);
    await expect(save).toBeDisabled();
    await page.getByRole('button', { name: 'Применить', exact: true }).press('Enter');
    await expect(save).toBeEnabled();
    await save.click();
    await expect(page.getByTestId('storage-status')).toHaveText('Сохранено');
    expect(writes).toHaveLength(2);
    await expect(page.getByTestId('pilot-revision')).not.toHaveText(revision);
  } finally { await pilot.close(); }
});

test('expired Workspace session can reauthorize and create a document explicitly', async ({ page }) => {
  const pilot = await expiredPilot();
  try {
    await enter(page, pilot.instance);
    const list = page.getByRole('region', { name: 'Мои документы' });
    await expect(list.getByText('У вас пока нет документов.')).toBeVisible();
    await pilot.expire();
    const createButton = page.getByRole('button', { name: 'Создать проект сайта' });
    let writes = 0;
    page.on('request', request => { if (request.url().endsWith('/commands/create-web-page-project-v1')) writes++; });
    const failed = page.waitForResponse(response => response.url().endsWith('/commands/create-web-page-project-v1'));
    await createButton.click();
    expect((await failed).status()).toBe(401);
    await expect(createButton).toBeDisabled();
    await page.getByText('Повторная авторизация', { exact: true }).click();
    await reauthorize(page, pilot.instance, 'foreignCode');
    await expect(page.getByText('Сессию для этого Workspace подтвердить не удалось.')).toBeVisible();
    await reauthorize(page, pilot.instance, 'ownerCode');
    await expect(page.getByText('Сессия Workspace обновлена.')).toBeVisible();
    await expect(list.getByText('У вас пока нет документов.')).toBeVisible();
    expect(writes).toBe(1);
    await createButton.click();
    await expect(list.getByRole('button', { name: 'День открытых мастерских', exact: true })).toBeVisible();
    expect(writes).toBe(2);
  } finally { await pilot.close(); }
});

test('Workspace retains an uncertain Create command through session replacement', async ({ page }) => {
  const pilot = await expiredPilot();
  try {
    await enter(page, pilot.instance);
    const list = page.getByRole('region', { name: 'Мои документы' });
    await expect(list.getByText('У вас пока нет документов.')).toBeVisible();
    // Age the session before the write so its expiration leaves the receipt window open.
    pilot.advanceTo(870_000);
    const createButton = page.getByRole('button', { name: 'Создать проект сайта' });
    const commands: Array<string | null> = [], statusRequests: Array<string | null> = [];
    page.on('request', request => {
      if (request.url().endsWith('/commands/create-web-page-project-v1')) commands.push(request.postData());
      if (request.url().endsWith('/status/create-web-page-project-v1')) statusRequests.push(request.postData());
    });
    let committed = 0;
    await page.route('**/commands/create-web-page-project-v1', async route => {
      committed = (await route.fetch({ maxRetries: 0 })).status();
      await route.abort('failed');
    }, { times: 1 });
    await createButton.click();
    await expect(page.getByTestId('storage-status')).toContainText('Исход сохранения неизвестен');
    expect(committed).toBe(200);
    await pilot.expire();
    const receipt = page.getByRole('button', { name: 'Проверить receipt' });
    const refused = page.waitForResponse(response => response.url().endsWith('/status/create-web-page-project-v1'));
    await receipt.click();
    expect((await refused).status()).toBe(401);
    await expect(receipt).toBeDisabled();
    await page.getByText('Повторная авторизация', { exact: true }).click();
    await reauthorize(page, pilot.instance, 'ownerCode');
    await expect(page.getByText('Сессия Workspace обновлена.')).toBeVisible();
    await expect(createButton).toBeDisabled();
    await expect(receipt).toBeEnabled();
    const recovery = page.waitForResponse(response => response.url().endsWith('/status/create-web-page-project-v1'));
    await receipt.click();
    const recovered = await recovery;
    const envelope = await recovered.json();
    expect({ status: recovered.status(), kind: envelope.result?.kind, error: envelope.error }).toEqual({
      status: 200, kind: 'committed', error: undefined,
    });
    await expect(page.getByTestId('storage-status')).toContainText('результат восстановлен по receipt');
    await expect(list.getByRole('button', { name: 'День открытых мастерских', exact: true })).toHaveCount(1);
    expect(commands).toHaveLength(1);
    expect(statusRequests).toEqual([commands[0], commands[0]]);
  } finally { await pilot.close(); }
});


test('an expired Create receipt unlocks the owned list without assuming success or repeating Create', async ({ page }) => {
  const pilot = await expiredPilot();
  try {
    await enter(page, pilot.instance);
    const list = page.getByRole('region', { name: 'Мои документы' });
    const refresh = list.getByRole('button', { name: 'Обновить список' });
    const document = list.getByRole('button', { name: 'День открытых мастерских', exact: true });
    const createButton = page.getByRole('button', { name: 'Создать проект сайта' });
    const status = page.getByTestId('storage-status');
    const commands: Array<string | null> = [], statusRequests: Array<string | null> = [];
    page.on('request', request => {
      if (request.url().endsWith('/commands/create-web-page-project-v1')) commands.push(request.postData());
      if (request.url().endsWith('/status/create-web-page-project-v1')) statusRequests.push(request.postData());
    });
    let committedRevision: string | undefined;
    await page.route('**/commands/create-web-page-project-v1', async route => {
      const saved = await route.fetch({ maxRetries: 0 });
      expect(saved.status()).toBe(200);
      committedRevision = (await saved.json()).result.receipt.document.revisionId;
      await route.abort('failed');
    }, { times: 1 });
    await expect(list.getByText('У вас пока нет документов.')).toBeVisible();
    await createButton.click();
    await expect(status).toContainText('Исход сохранения неизвестен');
    expect(committedRevision).toBeDefined();

    await pilot.expire();
    const receipt = page.getByRole('button', { name: 'Проверить receipt' });
    const refused = page.waitForResponse(response => response.url().endsWith('/status/create-web-page-project-v1'));
    await receipt.click();
    expect((await refused).status()).toBe(401);
    await expect(receipt).toBeDisabled();

    await page.getByText('Повторная авторизация', { exact: true }).click();
    await reauthorize(page, pilot.instance, 'foreignCode');
    await expect(page.getByText('Сессию для этого Workspace подтвердить не удалось.')).toBeVisible();
    await expect(refresh).toBeDisabled();
    await expect(document).toHaveCount(0);
    await reauthorize(page, pilot.instance, 'ownerCode');
    await expect(page.getByText('Сессия Workspace обновлена.')).toBeVisible();

    await page.route('**/status/create-web-page-project-v1', route => route.fulfill({ status: 503,
      json: { scope: WEB_PAGE_WORKSPACE_HTTP_SCOPE, result: { kind: 'receipt-expired' } },
    }), { times: 1 });
    const temporary = page.waitForResponse(response => response.url().endsWith('/status/create-web-page-project-v1'));
    await receipt.click();
    expect((await temporary).status()).toBe(503);
    await expect(status).toContainText('Исход сохранения неизвестен');
    await expect(refresh).toBeDisabled();
    const settled = page.waitForResponse(response => response.url().endsWith('/status/create-web-page-project-v1'));
    await receipt.click();
    const expired = await settled;
    expect(expired.status()).toBe(410);
    const { result } = await expired.json();
    expect(result.kind).toBe('receipt-expired');
    expect(result.receipt).toBeUndefined();
    expect(result.operationStatus).toBeUndefined();
    await expect(status).toContainText('Срок проверки receipt истёк. Исход операции не подтверждён.');
    await expect(receipt).toHaveCount(0);
    await expect(createButton).toBeDisabled();
    await refresh.click();
    await expect(document).toHaveCount(1);
    await document.press('Enter');
    await expect(page.getByTestId('pilot-revision')).toHaveText(committedRevision!);
    await expect(status).toHaveText(/Исход операции не подтверждён/);
    expect(commands).toHaveLength(1);
    expect(statusRequests).toEqual([commands[0], commands[0], commands[0]]);
  } finally { await pilot.close(); }
});

for (const concurrentSave of [false, true]) {
  test('expired Save receipt keeps both forms of draft after ' + (concurrentSave ? 'a rejected write' : 'a commit'), async ({ browser, page }) => {
    const pilot = await expiredPilot();
    try {
      await enter(page, pilot.instance);
      await create(page);
      const original = (await page.getByTestId('pilot-revision').textContent())!;
      let winnerRevision: string | undefined;
      if (concurrentSave) {
        const winner = await browser.newPage();
        const credentials = readFileSync(pilot.instance.info.credentials, 'utf8');
        process.kill(pilot.instance.info.pid, 'SIGUSR2');
        await expect.poll(() => readFileSync(pilot.instance.info.credentials, 'utf8') !== credentials).toBe(true);
        await enter(winner, pilot.instance);
        await winner.getByRole('region', { name: 'Мои документы' }).getByRole('button', { name: 'День открытых мастерских' }).click();
        await edit(winner, 'Подтверждённая конкурентная правка');
        await winner.getByRole('button', { name: 'Сохранить', exact: true }).click();
        await expect(winner.getByTestId('storage-status')).toHaveText('Сохранено');
        winnerRevision = (await winner.getByTestId('pilot-revision').textContent())!;
        await winner.close();
      }
      await edit(page, 'Применённый заголовок', 'Применённый текст');
      const commands: Array<string | null> = [], statusRequests: Array<string | null> = [];
      page.on('request', request => {
        if (request.url().endsWith('/commands/save-web-page-v1')) commands.push(request.postData());
        if (request.url().endsWith('/status/save-web-page-v1')) statusRequests.push(request.postData());
      });
      let serverStatus = 0;
      await page.route('**/commands/save-web-page-v1', async route => {
        const response = await route.fetch({ maxRetries: 0 });
        serverStatus = response.status();
        if (!concurrentSave) winnerRevision = (await response.json()).result.receipt.document.revisionId;
        await route.abort('failed');
      }, { times: 1 });
      const save = page.getByRole('button', { name: 'Сохранить', exact: true });
      await save.click();
      const status = page.getByTestId('storage-status');
      await expect(status).toContainText('Исход сохранения неизвестен');
      expect(serverStatus).toBe(concurrentSave ? 409 : 200);
      await page.getByLabel(/^Заголовок/).fill('Неприменённый заголовок');
      await page.getByLabel(/^Основной текст/).fill('Неприменённый текст');
      await pilot.expire();
      const check = page.getByRole('button', { name: 'Проверить receipt' });
      await check.click();
      await expect(check).toBeDisabled();
      await page.getByText('Повторная авторизация', { exact: true }).click();
      await reauthorize(page, pilot.instance, 'ownerCode');
      await expect(page.getByText('Сессия обновлена для владельца этой ревизии.')).toBeVisible();
      await check.click();
      await expect(status).toContainText('Срок проверки receipt истёк. Исход операции не подтверждён.');
      await expect(page.getByTestId('pilot-revision')).toHaveText(original);
      await expect(page.getByLabel(/^Заголовок/)).toHaveValue('Неприменённый заголовок');
      await expect(page.getByLabel(/^Основной текст/)).toHaveValue('Неприменённый текст');
      await expect(save).toBeDisabled();
      await page.getByRole('button', { name: 'К моим документам', exact: true }).click();
      const recovery = page.getByRole('region', { name: 'Правки после истечения receipt' });
      await recovery.locator('summary').click();
      const [recovered] = JSON.parse(await recovery.getByLabel('Правки для ручного копирования').inputValue());
      expect(recovered.revisionId).toBe(original);
      expect(recovered.draft.hero).toEqual({ heading: 'Неприменённый заголовок', body: 'Неприменённый текст' });
      expect(recovered.applied.hero.heading).toBe('Применённый заголовок');
      expect(recovered.applied.hero.body.text).toBe('Применённый текст');
      const list = page.getByRole('region', { name: 'Мои документы' });
      await list.getByRole('button', { name: 'Обновить список' }).click();
      await list.getByRole('button', { name: concurrentSave ? 'Подтверждённая конкурентная правка' : 'Применённый заголовок', exact: true }).click();
      await expect(page.getByTestId('pilot-revision')).toHaveText(winnerRevision!);
      await expect(recovery).toBeVisible();
      await expect(save).toBeDisabled();
      await page.getByRole('button', { name: 'К моим документам', exact: true }).click();
      const proof = page.waitForResponse(r => r.url().endsWith('/recovery/save-web-page-v1'));
      await page.getByRole('button', { name: 'Сверить исходную операцию' }).press('Enter');
      const result = await (await proof).json();
      if (concurrentSave) {
        expect(result.result.kind).toBe('operation-rejected');
        expect(result.result).not.toHaveProperty('receipt');
        await expect(page.getByText('Подтверждено: исходная операция отклонена. Записи не было.')).toBeFocused();
      } else {
        expect(result.result).toMatchObject({ kind: 'operation-recovered', receipt: { document: { revisionId: winnerRevision } } });
        await expect(page.getByText(/Исходная операция подтверждена/)).toBeFocused();
      }
      await expect(recovery).toBeVisible();
      expect(commands).toHaveLength(1);
      expect(statusRequests).toEqual([commands[0], commands[0]]);
    } finally { await pilot.close(); }
  });
}

for (const operation of ['add-web-page-document-v1', 'save-site-manifest-v1', 'save-site-shell-v1'] as const) {
  test('real receipt deadline for ' + operation + ' preserves drafts and reopens the committed revision', async ({ page }, info) => {
    test.setTimeout(115_000);
    const children: Instance[] = [];
    try {
      const server = await start(children);
      await enter(page, server);
      await create(page);
      const docs = page.getByRole('region', { name: 'Мои документы' });
      const pages = page.getByRole('navigation', { name: 'Страницы проекта' });
      const original = (await page.getByTestId('pilot-revision').textContent())!;
      await edit(page, 'Применённый черновик A', 'Применённый текст A');
      await page.getByLabel(/^Основной текст/).fill('Неприменённый черновик A · 😀');
      const shell = operation === 'save-site-shell-v1';
      const structure = operation === 'save-site-manifest-v1';
      if (structure || shell) {
        await pages.getByRole('button', { name: 'Структура сайта' }).press('Enter');
        if (shell) {
          await page.getByRole('button', { name: 'Сохранить структуру' }).click();
          await expect(page.getByText('Открыта подтверждённая структура сайта.')).toBeVisible();
          await page.getByRole('button', { name: 'Вернуться в Editor' }).click();
          await page.getByRole('navigation', { name: 'Слои страницы' }).getByRole('button', { name: 'Header', exact: true }).press('Enter');
          await page.getByLabel('Название сайта').fill('Сохранённая оболочка');
          await page.getByLabel('Подтверждаю изменение общих компонентов').check();
        } else {
          await page.getByRole('textbox', { name: 'Slug', exact: true }).fill('new-route');
        }
      }

      const commands: Array<string | null> = [], checks: Array<string | null> = [];
      page.on('request', request => {
        if (request.url().endsWith('/commands/' + operation)) commands.push(request.postData());
        if (request.url().endsWith('/status/' + operation)) checks.push(request.postData());
      });
      let commitTime = 0, committedProject = '', addedDocument = '';
      const commandPath = '**/commands/' + operation, statusPath = '**/status/' + operation;
      await page.route(commandPath, async route => {
        const response = await route.fetch({ maxRetries: 0 });
        expect(response.status()).toBe(200);
        const result = (await response.json()).result;
        expect(result.kind).toBe('committed');
        committedProject = result.receipt.revision.id;
        addedDocument = result.receipt.document?.documentId ?? '';
        commitTime = Date.now();
        await route.abort('failed');
      }, { times: 1 });
      const action = page.getByRole('button', {
        name: shell ? 'Сохранить Site Shell' : structure ? 'Сохранить структуру' : 'Добавить страницу', exact: true,
      });
      await action.click();
      const status = page.getByTestId('storage-status');
      await expect(status).toContainText('Исход сохранения неизвестен');
      expect(committedProject).not.toBe('');
      expect(commitTime).toBeGreaterThan(0);

      const check = page.getByRole('button', { name: 'Проверить receipt' });
      await page.route(statusPath, route => route.abort('internetdisconnected'), { times: 1 });
      await check.click();
      await expect(status).toContainText('Исход сохранения неизвестен');
      await expect(check).toBeEnabled();
      await expect(action).toBeDisabled();

      await new Promise(resolve => setTimeout(resolve, Math.max(0, 65_100 - (Date.now() - commitTime))));
      const checkReceipt = page.waitForResponse(response => response.url().endsWith('/status/' + operation));
      await check.click();
      const expired = await checkReceipt;
      const result = (await expired.json()).result;
      const report = { operation, secondsSinceCommit: (Date.now() - commitTime) / 1000, http: expired.status(), kind: result.kind, commands: commands.length, statusRequests: checks.length };
      writeFileSync(info.outputPath('deadline.json'), JSON.stringify(report, null, 2));
      expect(report.secondsSinceCommit).toBeGreaterThanOrEqual(65);
      expect(expired.status()).toBe(410);
      expect(result.kind).toBe('receipt-expired');
      expect(result.receipt).toBeUndefined();
      expect(result.operationStatus).toBeUndefined();
      await expect(status).toContainText('Срок проверки receipt истёк. Исход операции не подтверждён.');
      await expect(check).toHaveCount(0);
      await page.getByRole('button', { name: 'К моим документам', exact: true }).click();

      const recovery = page.getByRole('region', { name: 'Правки после истечения receipt' });
      await recovery.locator('summary').click();
      const savedDraft = JSON.parse(await recovery.getByLabel('Правки для ручного копирования').inputValue());
      const [entry] = Array.isArray(savedDraft) ? savedDraft : savedDraft.documents;
      expect(entry.revisionId).toBe(original);
      expect(entry.applied.hero.heading).toBe('Применённый черновик A');
      expect(entry.draft.hero.body).toBe('Неприменённый черновик A · 😀');
      if (structure) expect(Object.values(savedDraft.structure.pages)).toContainEqual({ slug: 'new-route' });
      if (shell) expect(savedDraft.shell.header.siteName).toBe('Сохранённая оболочка');

      const proof = page.waitForResponse(r => r.url().endsWith('/recovery/' + operation));
      await page.getByRole('button', { name: 'Сверить исходную операцию' }).press('Enter');
      const confirmation = await proof;
      expect(confirmation.status()).toBe(200);
      expect(confirmation.request().postData()).toBe(commands[0]);
      expect((await confirmation.json()).result).toMatchObject({ kind: 'operation-recovered', receipt: {
        revision: { id: committedProject }, ...(addedDocument ? { document: { documentId: addedDocument } } : {}),
      } });
      await expect(page.getByText(/Исходная операция подтверждена/)).toBeFocused();
      if (addedDocument) await expect(docs.getByRole('button', { name: 'Вторая страница события', exact: true })).toHaveCount(1);
      await docs.getByRole('button', { name: 'День открытых мастерских', exact: true }).click();
      await page.getByText('Подтверждённая ревизия', { exact: true }).click();
      const locator = JSON.parse(await page.getByLabel('Ссылка на ревизию').inputValue());
      expect(locator.revision.id).toBe(committedProject);
      await expect(page.getByTestId('pilot-revision')).toHaveText(original);
      await expect(recovery).toBeVisible();
      expect(commands).toHaveLength(1);
      expect(checks).toEqual([commands[0], commands[0]]);
    } finally { await cleanup(children); }
  });
}

test('a failed Preview-to-Editor read keeps Preview open and never saves to the previously active page', async ({ page }, info) => {
  const children: Instance[] = [];
  try {
    const server = await start(children);
    await enter(page, server);
    await create(page);
    const pages = page.getByRole('navigation', { name: 'Страницы проекта' });
    await pages.getByRole('button', { name: 'Добавить страницу' }).click();
    await expect(pages.getByRole('button', { name: 'Вторая страница события' })).toHaveAttribute('aria-current', 'page');
    await pages.getByRole('button', { name: 'Добавить страницу' }).click();
    await expect(pages.getByRole('button', { name: 'Страница события 3' })).toHaveAttribute('aria-current', 'page');
    await pages.getByRole('button', { name: 'Структура сайта' }).click();
    await page.getByRole('list', { name: 'Порядок страниц' }).getByRole('listitem')
      .filter({ has: page.locator('input[value="День открытых мастерских"]') }).getByRole('radio', { name: 'Главная' }).check();
    await page.getByRole('button', { name: 'Сохранить структуру' }).click();
    await expect(page.getByText('Открыта подтверждённая структура сайта.')).toBeVisible();
    await page.getByRole('button', { name: 'К Workspace' }).click();
    await page.getByRole('region', { name: 'Мои документы' }).getByRole('button', { name: 'День открытых мастерских', exact: true }).click();
    await expect(pages.getByRole('button', { name: 'День открытых мастерских', exact: true })).toHaveAttribute('aria-current', 'page');
    await pages.getByRole('button', { name: 'Структура сайта' }).click();
    await page.getByRole('button', { name: 'Preview сайта', exact: true }).click();
    const preview = page.getByRole('region', { name: 'Preview сайта' });
    await expect(preview.locator('article').getByRole('heading', { name: 'День открытых мастерских', exact: true })).toBeVisible();
    const readPath = '/commands/read-web-page-v1';
    const loaded = page.waitForResponse(r => r.url().endsWith(readPath));
    await preview.getByRole('link', { name: 'Вторая страница события' }).click();
    const previewRead = await loaded;
    expect(previewRead.status()).toBe(200);
    const target = JSON.parse(previewRead.request().postData()!);
    await expect(preview.locator('article').getByRole('heading', { name: 'Вторая страница события' })).toBeVisible();
    await page.route('**' + readPath, route => route.fulfill({ status: 503,
      json: { scope: WEB_PAGE_WORKSPACE_HTTP_SCOPE, error: 'C_CAPACITY', outcome: 'NOT_ADMITTED' },
    }), { times: 1 });
    const failed = page.waitForResponse(r => r.url().endsWith(readPath) && r.status() === 503);
    const open = preview.getByRole('button', { name: 'Редактировать эту страницу' });
    await open.press('Enter');
    expect(JSON.parse((await failed).request().postData()!)).toEqual(target);
    await expect(page.getByTestId('storage-status')).toHaveText('Не удалось открыть указанную ревизию.');
    await evidence(page, info, 'preview-open-refused');
    await expect(preview).toBeVisible();
    const saves = page.getByRole('button', { name: 'Сохранить', exact: true });
    await expect(saves).toHaveCount(0);

    const reopened = page.waitForResponse(r => r.url().endsWith(readPath) && r.status() === 200);
    await open.press('Enter');
    expect(JSON.parse((await reopened).request().postData()!)).toEqual(target);
    await expect(pages.getByRole('button', { name: 'Вторая страница события' })).toHaveAttribute('aria-current', 'page');
    await edit(page, 'Сохранить только в B');
    const saveResponse = page.waitForResponse(r => r.url().endsWith('/commands/save-web-page-v1'));
    await saves.click();
    const written = await saveResponse;
    expect(written.status()).toBe(200);
    expect((await written.json()).result.receipt.document.documentId).toBe(target.documentId);
  } finally { await cleanup(children); }
});


test('document discovery exposes bounded loading and error states and supports safe retry', async ({ page }) => {
  const children: Instance[] = [];
  try {
    const h = await start(children);
    let allowRequest!: () => void;
    const gate = new Promise<void>(resolve => { allowRequest = resolve; });
    const pattern = '**/commands/list-web-page-documents-v1';
    await page.route(pattern, async route => { await gate; await route.abort('failed'); }, { times: 1 });
    await enter(page, h);
    const list = page.getByRole('region', { name: 'Мои документы' });
    try {
      await expect(list).toHaveAttribute('aria-busy', 'true');
      await expect(list.getByText('Загружаем документы…')).toBeVisible();
    } finally { allowRequest(); }
    await expect(list.getByText('Не удалось загрузить документы.', { exact: false })).toBeVisible();
    await list.getByRole('button', { name: 'Обновить список' }).click();
    await expect(list.getByText('У вас пока нет документов.')).toBeVisible();
  } finally { await cleanup(children); }
});


for (const width of [1440, 768, 390, 320]) {
  for (const [theme, scheme] of [['Светлая','light'], ['Тёмная','dark']] as const) {
    test('live Astra Workspace & Editor keyboard and fit ' + width + ' ' + scheme, async ({ page }, info) => {
      const children: Instance[] = [];
      try {
        await page.setViewportSize({ width, height: 900 });
        const h = await start(children);
        const errors: string[] = [];
        page.on('pageerror', error => errors.push(error.message));
        const assets: string[] = [];
        page.on('response', response => { if (response.request().method() === 'GET' && response.status() >= 400) assets.push(response.url()); });
        await enter(page, h);
        const themeControl = page.getByLabel('Тема оболочки');
        if (width === 1440) {
          await page.emulateMedia({ colorScheme: scheme });
          await themeControl.selectOption('system');
          await expect(page.locator('.zs-platform')).toHaveAttribute('data-zarya-mode', 'system');
          await expect(page.locator('.zs-platform')).toHaveAttribute('data-zarya-scheme', scheme);
        }
        await themeControl.selectOption({ label: theme });
        const surface = page.locator('.zs-platform');
        await expect(surface).toHaveAttribute('data-zarya-scheme', scheme);
        const fits = async () => expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        await fits();
        await create(page);
        await expect(page.getByRole('heading', { level: 1, name: 'День открытых мастерских' })).toBeFocused();
        await edit(page, 'Новая программа');
        await page.getByRole('button', { name: 'Preview', exact: true }).press('Enter');
        const preview = page.getByRole('region', { name: 'Preview WebPage' });
        await expect(preview.getByRole('heading', { name: 'Новая программа' })).toBeVisible();
        await preview.getByRole('link', { name: 'Посмотреть программу' }).press('Enter');
        await expect(preview.locator('.zwp-program')).toBeFocused();
        await fits();
        await page.getByRole('button', { name: 'Сохранить', exact: true }).press('Enter');
        await expect(page.getByTestId('storage-status')).toHaveText('Сохранено');
        await page.getByRole('button', { name: 'В редактор' }).press('Enter');
        if (width === 1440 && scheme === 'dark' || width === 390 && scheme === 'light') {
          await evidence(page, info, 'editor-' + width + '-' + scheme);
        }
        await page.getByRole('button', { name: 'К Workspace' }).press('Enter');
        await expect(page.getByRole('region', { name: 'Мои документы' }).getByRole('button', { name: 'Новая программа' })).toBeVisible();
        if (width === 1440 && scheme === 'dark' || width === 390 && scheme === 'light') {
          await evidence(page, info, 'workspace-' + width + '-' + scheme);
        }
        expect(errors).toEqual([]);
        expect(assets).toEqual([]);
      } finally { await cleanup(children); }
    });
  }
}

test('two pages retain independent drafts and reopen the same revisions after a server restart', async ({ browser, page }, info) => {
  const children: Instance[] = [];
  try {
    const server = await start(children);
    await page.setViewportSize({ width: 1440, height: 900 });
    await enter(page, server);
    const genesisResponse = page.waitForResponse(r => r.url().endsWith('/commands/create-web-page-project-v1'));
    await create(page);
    const genesis = (await (await genesisResponse).json()).result.receipt;
    const nav = page.getByRole('navigation', { name: 'Страницы проекта' });
    const first = 'День открытых мастерских', second = 'Вторая страница события';

    await page.getByRole('navigation', { name: 'Слои страницы' }).getByRole('button', { name: 'Hero', exact: true }).press('Enter');
    await page.getByLabel(/^Заголовок/).fill('Первая страница · заголовок');
    const addedResponse = page.waitForResponse(r => r.url().endsWith('/commands/add-web-page-document-v1'));
    await nav.getByRole('button', { name: 'Добавить страницу' }).press('Enter');
    await expect(nav.getByRole('button', { name: second })).toHaveAttribute('aria-current', 'page');
    const added = (await (await addedResponse).json()).result.receipt;
    expect(added.projectId).toBe(genesis.projectId);
    expect(added.document.documentId).not.toBe(genesis.document.documentId);
    expect(added.parentRevisionId).toBe(genesis.revision.id);
    expect(pinned(added.document)).toEqual(pinned(genesis.document));

    const save = async (target: Page) => {
      const response = target.waitForResponse(r => r.url().endsWith('/commands/save-web-page-v1'));
      await target.getByRole('button', { name: 'Сохранить', exact: true }).press('Enter');
      await expect(target.getByRole('status')).toHaveText('Сохранено');
      const saved = await response;
      return { receipt: (await saved.json()).result.receipt,
        bytes: Buffer.from(JSON.parse(saved.request().postData()!).payload, 'utf8') };
    };
    const secondTitle = 'Расписание и участники';
    await edit(page, secondTitle, 'Текст второй страницы');
    await page.getByRole('button', { name: 'Preview', exact: true }).press('Enter');
    await expect(page.getByRole('region', { name: 'Preview WebPage' }).getByRole('heading', { name: secondTitle })).toBeVisible();
    const savedSecond = await save(page);
    await expect(nav.getByRole('button', { name: secondTitle })).toHaveAttribute('aria-current', 'page');
    await page.getByRole('button', { name: 'К Workspace' }).press('Enter');
    const leave = page.getByRole('dialog', { name: 'Выйти в Мои документы?' });
    await expect(leave.getByRole('list', { name: 'Изменённые страницы' })).toContainText(first);
    await expect(leave.getByRole('list', { name: 'Изменённые страницы' })).not.toContainText(secondTitle);
    await expect(leave.getByText('Черновики хранятся только в текущей вкладке.', { exact: false })).toBeVisible();
    await leave.getByRole('button', { name: 'Вернуться к редактированию' }).press('Enter');
    await expect(nav.getByRole('button', { name: secondTitle })).toHaveAttribute('aria-current', 'page');
    await nav.getByRole('button', { name: first }).press('Enter');
    const firstTitle = 'Первая страница · заголовок';
    await expect(page.getByLabel(/^Заголовок/)).toHaveValue(firstTitle);
    await expect(page.getByRole('button', { name: 'Сохранить', exact: true })).toBeDisabled();
    await edit(page, firstTitle, 'Текст первой страницы');
    const savedFirst = await save(page);
    expect(savedFirst.receipt.parentRevisionId).toBe(savedSecond.receipt.revision.id);
    await expect(nav.getByRole('button', { name: firstTitle })).toHaveAttribute('aria-current', 'page');
    const third = page.waitForResponse(r => r.url().endsWith('/commands/add-web-page-document-v1'));
    await nav.getByRole('button', { name: 'Добавить страницу' }).press('Enter');
    await expect(nav.getByRole('button', { name: 'Страница события 3' })).toHaveAttribute('aria-current', 'page');
    const thirdReceipt = (await (await third).json()).result.receipt;
    expect(thirdReceipt.parentRevisionId).toBe(savedFirst.receipt.revision.id);
    await evidence(page, info, 'multipage-editor-desktop');

    await page.close();
    await server.close();
    const restarted = await start(children, ['--resume', server.info.state]);
    const mobile = await browser.newPage({ viewport: { width: 390, height: 900 } });
    await enter(mobile, restarted);
    const workspace = mobile.getByRole('region', { name: 'Мои документы' });
    const project = workspace.getByRole('region', { name: 'Проект сайта 1' });
    await expect(project.getByRole('button', { name: firstTitle })).toBeVisible();
    await expect(project.getByRole('button', { name: secondTitle })).toBeVisible();
    await expect(project.getByRole('button', { name: 'Страница события 3' })).toBeVisible();
    await evidence(mobile, info, 'multipage-workspace-mobile');
    for (const [title, text, { receipt, bytes }] of [
      [firstTitle, 'Текст первой страницы', savedFirst], [secondTitle, 'Текст второй страницы', savedSecond],
    ] as const) {
      const read = mobile.waitForResponse(r => r.url().endsWith('/commands/read-web-page-v1'));
      const buttons = title === firstTitle ? project : mobile.getByRole('navigation', { name: 'Страницы проекта' });
      await buttons.getByRole('button', { name: title }).press('Enter');
      await expect(mobile.getByTestId('pilot-revision')).toHaveText(receipt.document.revisionId);
      await expect(mobile.getByTestId('pilot-digest')).toHaveText(receipt.document.sha256);
      const opened = (await (await read).json()).result;
      expect(opened.projectRevision.id).toBe(thirdReceipt.revision.id);
      expect(Buffer.from(opened.document.payload, 'base64')).toEqual(bytes);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(receipt.document.sha256);
      expect(pinned(opened.document)).toEqual(pinned(receipt.document));
      await mobile.getByRole('button', { name: 'Preview', exact: true }).press('Enter');
      const preview = mobile.getByRole('region', { name: 'Preview WebPage' });
      await expect(preview.getByRole('heading', { name: title })).toBeVisible();
      await expect(preview.getByText(text)).toBeVisible();
    }
    for (const width of [320, 768, 390]) {
      await mobile.setViewportSize({ width, height: 900 });
      await expect(mobile.getByRole('navigation', { name: 'Страницы проекта' })).toBeVisible();
      await expect(mobile.getByRole('button', { name: 'Добавить страницу' })).toBeVisible();
      await expect.poll(() => mobile.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }
    await evidence(mobile, info, 'multipage-preview-mobile');
    await mobile.getByRole('button', { name: 'В редактор' }).press('Enter');
    await edit(mobile, 'Продолжение второй страницы');
    const continued = await save(mobile);
    expect(continued.receipt.document.documentId).toBe(savedSecond.receipt.document.documentId);
    expect(continued.receipt.document.revisionId).not.toBe(savedSecond.receipt.document.revisionId);
    const foreign = await browser.newPage();
    await enter(foreign, restarted, 'foreignCode');
    await expect(foreign.getByRole('region', { name: 'Мои документы' }).getByText('У вас пока нет документов.')).toBeVisible();
    await foreign.close();
    await mobile.close();
  } finally { await cleanup(children); }
});

test('late receipt preserves both page drafts and a stale project head cannot save a different page', async ({ page, browser }) => {
  const children: Instance[] = [];
  try {
    const server = await start(children, ['--test-drop-edit']);
    await enter(page, server);
    await create(page);
    const nav = page.getByRole('navigation', { name: 'Страницы проекта' });
    const first = nav.getByRole('button', { name: 'День открытых мастерских' });
    await page.getByRole('navigation', { name: 'Слои страницы' }).getByRole('button', { name: 'Hero', exact: true }).press('Enter');
    await page.getByLabel(/^Заголовок/).fill('Черновик первой страницы');
    await nav.getByRole('button', { name: 'Добавить страницу' }).press('Enter');
    await expect(nav.getByRole('button', { name: 'Вторая страница события' })).toHaveAttribute('aria-current', 'page');
    let writes = 0;
    page.on('request', request => { if (request.url().endsWith('/commands/save-web-page-v1')) writes++; });

    await edit(page, 'Вторая · подтверждённая');
    await page.getByRole('button', { name: 'Сохранить', exact: true }).press('Enter');
    await expect(page.getByTestId('storage-status')).toContainText('Исход сохранения неизвестен');
    await expect(first).toBeDisabled();
    await edit(page, 'Вторая · более новая правка');
    const recovery = page.waitForResponse(r => r.url().endsWith('/status/save-web-page-v1'));
    await page.getByRole('button', { name: 'Проверить receipt' }).press('Enter');
    const { receipt } = (await (await recovery).json()).result;
    await expect(page.getByTestId('storage-status')).toContainText('Изменено · предыдущая ревизия подтверждена по receipt');
    await expect(page.getByTestId('pilot-revision')).toHaveText(receipt.document.revisionId);
    await expect(page.getByLabel(/^Заголовок/)).toHaveValue('Вторая · более новая правка');
    expect(writes).toBe(1);

    await first.press('Enter');
    await expect(page.getByLabel(/^Заголовок/)).toHaveValue('Черновик первой страницы');
    await expect(page.getByRole('button', { name: 'Сохранить', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: 'К Workspace' }).press('Enter');
    const exit = page.getByRole('dialog', { name: 'Выйти в Мои документы?' });
    await expect(exit.getByRole('list', { name: 'Изменённые страницы' }).getByRole('listitem')).toHaveCount(2);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: 'К Workspace' })).toBeFocused();
    await expect(first).toHaveAttribute('aria-current', 'page');

    const previousAccess = readFileSync(server.info.credentials, 'utf8');
    process.kill(server.info.pid, 'SIGUSR2');
    await expect.poll(() => readFileSync(server.info.credentials, 'utf8') !== previousAccess).toBe(true);
    const otherTab = await browser.newPage();
    try {
      await enter(otherTab, server);
      await otherTab.getByRole('region', { name: 'Мои документы' }).getByRole('button', { name: 'Вторая · подтверждённая' }).press('Enter');
      await edit(otherTab, 'Вторая · сохранение из другой вкладки');
      await otherTab.getByRole('button', { name: 'Сохранить', exact: true }).press('Enter');
      await expect(otherTab.getByTestId('storage-status')).toHaveText('Сохранено');
      await edit(page, 'Черновик первой страницы');
      await page.getByRole('button', { name: 'Сохранить', exact: true }).press('Enter');
      await expect(page.getByTestId('storage-status')).toHaveText('Конфликт ревизий');
      await expect(page.getByLabel(/^Заголовок/)).toHaveValue('Черновик первой страницы');
      await nav.getByRole('button', { name: 'Вторая · подтверждённая', exact: true }).press('Enter');
      await expect(page.getByRole('region', { name: 'Canvas WebPage' })).toContainText('Вторая · более новая правка');
      await expect(page.getByRole('button', { name: 'Сохранить', exact: true })).toBeDisabled();
      expect(writes).toBe(2);
    } finally { await otherTab.close(); }
  } finally { await cleanup(children); }
});

test('project conflict copies two current drafts and both are restored after restart', async ({ page, browser }, info) => {
  const children: Instance[] = [];
  try {
    const server = await start(children);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: server.info.url });
    await enter(page, server);
    const created = page.waitForResponse(r => r.url().endsWith('/commands/create-web-page-project-v1'));
    await create(page);
    const first = (await (await created).json()).result.receipt;
    const nav = page.getByRole('navigation', { name: 'Страницы проекта' });
    const titleA = 'День открытых мастерских';
    const titleB = 'Вторая страница события';
    const titleC = 'Страница события 3';
    const pageTitle = (title: string) => page.getByRole('heading', { level: 1, name: title });
    const choose = async (title: string) => {
      await nav.getByRole('button', { name: title, exact: true }).press('Enter');
      await expect(nav.getByRole('button', { name: title, exact: true })).toHaveAttribute('aria-current', 'page');
      await expect(pageTitle(title)).toBeFocused();
    };
    const add = async (title: string) => {
      const response = page.waitForResponse(r => r.url().endsWith('/commands/add-web-page-document-v1'));
      await nav.getByRole('button', { name: 'Добавить страницу' }).press('Enter');
      await expect(pageTitle(title)).toBeFocused();
      const added = await response;
      return {
        receipt: (await added.json()).result.receipt,
        payload: JSON.parse(added.request().postData()!).payload as string,
      };
    };
    const second = await add(titleB);
    const third = await add(titleC);
    expect(await nav.getAttribute('aria-describedby')).toBeTruthy();
    await expect(nav).toHaveAccessibleDescription(/Названия страниц берутся из сохранённых заголовков Hero.*текущей вкладке/);

    const draftA = { heading: 'A · последний ввод', body: 'Первое предложение A. Второе предложение A · é' };
    const draftB = { heading: 'B · применённый текст', body: 'Новая версия B 🌅' };
    await choose(titleA);
    await page.getByRole('navigation', { name: 'Слои страницы' }).getByRole('button', { name: 'Hero', exact: true }).press('Enter');
    await page.getByLabel(/^Заголовок/).fill('A · промежуточный ввод');
    await page.getByLabel(/^Основной текст/).fill(draftA.body);
    await page.getByLabel(/^Заголовок/).fill(draftA.heading);
    await expect(page.getByTestId('storage-status')).toHaveText('Черновик');
    await choose(titleB);
    await edit(page, draftB.heading, draftB.body);
    await expect(page.getByTestId('storage-status')).toHaveText('Применено в сессии');

    const currentAccess = readFileSync(server.info.credentials, 'utf8');
    process.kill(server.info.pid, 'SIGUSR2');
    await expect.poll(() => readFileSync(server.info.credentials, 'utf8') !== currentAccess).toBe(true);
    const concurrentTitle = 'A · подтверждена другой вкладкой';
    const otherTab = await page.context().newPage();
    const docs = (tab: Page) => tab.getByRole('region', { name: 'Мои документы' });
    const save = async (tab: Page) => {
      const response = tab.waitForResponse(r => r.url().endsWith('/commands/save-web-page-v1'));
      await tab.getByRole('button', { name: 'Сохранить', exact: true }).press('Enter');
      await expect(tab.getByTestId('storage-status')).toHaveText('Сохранено');
      const saved = await response;
      return { receipt: (await saved.json()).result.receipt, payload: JSON.parse(saved.request().postData()!).payload as string };
    };
    let winner;
    try {
      await enter(otherTab, server);
      await docs(otherTab).getByRole('button', { name: titleA, exact: true }).press('Enter');
      await edit(otherTab, concurrentTitle, 'Версия из второй вкладки');
      winner = await save(otherTab);
      expect(winner.receipt.document.documentId).toBe(first.document.documentId);
    } finally { await otherTab.close(); }
    await page.bringToFront();

    let writes = 0;
    page.on('request', request => { if (request.url().endsWith('/commands/save-web-page-v1')) writes++; });
    const response = page.waitForResponse(r => r.url().endsWith('/commands/save-web-page-v1'));
    await page.getByRole('button', { name: 'Сохранить', exact: true }).press('Enter');
    const conflict = await response;
    expect(conflict.status()).toBe(409);
    expect((await conflict.json()).result.reason).toBe('EXPECTED_REVISION_MISMATCH');
    await expect(page.getByTestId('storage-status')).toHaveText('Конфликт ревизий');
    await expect(page.getByTestId('pilot-revision')).toHaveText(second.receipt.document.revisionId);
    const recovery = page.getByRole('region', { name: 'Восстановление после конфликта' });
    await recovery.getByText('Как продолжить работу', { exact: true }).press('Enter');
    await recovery.getByRole('button', { name: 'Скопировать все правки', exact: true }).press('Enter');
    await expect(recovery.getByRole('status')).toHaveText('Скопировано в буфер обмена. Количество страниц — 2.');
    const clipboard = await page.evaluate(() => navigator.clipboard.readText());
    const copied = JSON.parse(clipboard);
    expect(copied).toEqual([
      { title: titleA, documentId: first.document.documentId, hero: draftA },
      { title: titleB, documentId: second.receipt.document.documentId, hero: draftB },
    ]);
    expect(clipboard).not.toContain(third.receipt.document.documentId);
    await expect(page.getByTestId('pilot-revision')).toHaveText(second.receipt.document.revisionId);
    expect(writes).toBe(1);
    await evidence(page, info, 'conflict-both-pages-copied');

    await recovery.getByRole('button', { name: 'Перейти в «Мои документы»' }).press('Enter');
    const leave = page.getByRole('dialog', { name: 'Выйти в Мои документы?' });
    const affected = leave.getByRole('list', { name: 'Изменённые страницы' }).getByRole('listitem');
    await expect(affected).toHaveText([
      titleA + ' ' + first.document.documentId, titleB + ' ' + second.receipt.document.documentId,
    ]);
    await expect(leave.getByLabel('Правки для ручного копирования')).toHaveValue(clipboard);
    await expect(leave.getByRole('button', { name: 'Скопировать все правки' })).toBeVisible();
    await evidence(page, info, 'exit-lists-two-drafts');
    await leave.getByRole('button', { name: 'Вернуться к редактированию' }).press('Enter');
    await expect(leave).not.toBeVisible();

    await choose(titleA);
    await expect(page.getByLabel(/^Заголовок/)).toHaveValue(draftA.heading);
    await expect(page.getByLabel(/^Основной текст/)).toHaveValue(draftA.body);
    await expect(page.getByRole('region', { name: 'Canvas WebPage' })).toContainText(titleA);
    await choose(titleB);
    await expect(page.getByRole('region', { name: 'Canvas WebPage' })).toContainText(draftB.heading);
    await expect(page.getByRole('region', { name: 'Canvas WebPage' })).toContainText(draftB.body);
    await expect(page.getByRole('button', { name: 'Сохранить', exact: true })).toBeDisabled();
    expect(writes).toBe(1);

    await page.getByRole('button', { name: 'К Workspace' }).press('Enter');
    await leave.getByRole('button', { name: 'Выйти и удалить черновики' }).press('Enter');
    await docs(page).getByRole('button', { name: concurrentTitle, exact: true }).press('Enter');
    await expect(page.getByTestId('pilot-revision')).toHaveText(winner.receipt.document.revisionId);
    const a = copied.find((row: { documentId: string }) => row.documentId === first.document.documentId);
    const b = copied.find((row: { documentId: string }) => row.documentId === second.receipt.document.documentId);
    await edit(page, a.hero.heading, a.hero.body);
    expect(writes).toBe(1);
    const restoredA = await save(page);
    expect(restoredA.receipt.parentRevisionId).toBe(winner.receipt.revision.id);
    await choose(titleB);
    await edit(page, b.hero.heading, b.hero.body);
    expect(writes).toBe(2);
    const restoredB = await save(page);
    expect(restoredB.receipt.parentRevisionId).toBe(restoredA.receipt.revision.id);
    expect(writes).toBe(3);
    expect(restoredA.receipt.document.revisionId).not.toBe(winner.receipt.document.revisionId);
    expect(restoredB.receipt.document.revisionId).not.toBe(second.receipt.document.revisionId);

    await page.close();
    await server.close();
    const restarted = await start(children, ['--resume', server.info.state]);
    const reopened = await browser.newPage({ viewport: { width: 390, height: 900 } });
    try {
      await enter(reopened, restarted);
      const restored = [];
      for (const [title, saved] of [[draftA.heading, restoredA], [draftB.heading, restoredB], [titleC, third]] as const) {
        const read = reopened.waitForResponse(r => r.url().endsWith('/commands/read-web-page-v1'));
        const from = title === draftA.heading ? docs(reopened) : reopened.getByRole('navigation', { name: 'Страницы проекта' });
        await from.getByRole('button', { name: title, exact: true }).press('Enter');
        const { result } = await (await read).json();
        const { document, projectRevision } = result;
        await expect(reopened.getByTestId('pilot-revision')).toHaveText(saved.receipt.document.revisionId);
        await expect(reopened.getByTestId('pilot-digest')).toHaveText(saved.receipt.document.sha256);
        expect(projectRevision.id).toBe(restoredB.receipt.revision.id);
        expect(document.documentId).toBe(saved.receipt.document.documentId);
        expect(pinned(document)).toEqual(pinned(saved.receipt.document));
        const bytes = Buffer.from(document.payload, 'base64');
        expect(bytes).toEqual(Buffer.from(saved.payload, 'utf8'));
        expect(createHash('sha256').update(bytes).digest('hex')).toBe(document.sha256);
        await expect(reopened.getByRole('region', { name: 'Canvas WebPage' })).toContainText(title);
        if (title !== titleC) {
          await expect(reopened.getByRole('region', { name: 'Canvas WebPage' }))
            .toContainText(title === draftA.heading ? draftA.body : draftB.body);
        }
        restored.push({ title, documentId: document.documentId, revisionId: document.revisionId, sha256: document.sha256 });
        await evidence(reopened, info, 'after-restart-' + restored.length);
      }
      writeFileSync(info.outputPath('recovery.json'), JSON.stringify({
        conflict: 'EXPECTED_REVISION_MISMATCH', copied, saveRequests: writes,
        beforeRestore: [winner, second, third].map(entry => entry.receipt.document.revisionId),
        afterRestart: restored,
      }, null, 2) + '\n');
    } finally { await reopened.close(); }
  } finally { await cleanup(children); }
});


test('persistent DEV password signs in two tabs, revokes only one and reopens after process restart', async ({ page, context }) => {
  const children: Instance[] = [];
  const fixtureHome = mkdtempSync(join(realpathSync(tmpdir()), 'zarya-dev-auth-browser-'));
  const password = Buffer.from(fixturePassword);
  try {
    await provisionDevPassword(join(fixtureHome, '.zarya-local-dev', 'owner-argon2id-v1.json'), password);
    const first = await start(children, [], fixtureHome);
    await page.goto(first.info.url);
    await submitPassword(page, 'Войти', 'synthetic-wrong-test-passphrase');
    await expect(page.getByRole('alert')).toContainText('Пароль не подошёл. Введите его ещё раз.');
    await submitPassword(page, 'Войти');
    await create(page);
    await edit(page, 'Подтверждено через DEV-пароль');
    await page.getByRole('button', { name: 'Сохранить', exact: true }).press('Enter');
    await expect(page.getByTestId('storage-status')).toHaveText('Сохранено');
    await page.getByText('Подтверждённая ревизия', { exact: true }).click();
    const revision = await page.getByTestId('pilot-revision').innerText();
    const digest = await page.getByTestId('pilot-digest').innerText();

    const second = await context.newPage();
    await second.goto(first.info.url);
    await submitPassword(second, 'Войти');
    const docs = second.getByRole('region', { name: 'Мои документы' });
    await expect(docs.getByRole('button', { name: 'Подтверждено через DEV-пароль' })).toBeVisible();
    await second.getByRole('button', { name: 'Выйти из сессии' }).click();
    await second.getByRole('dialog', { name: 'Выйти из сессии?' })
      .getByRole('button', { name: 'Подтвердить выход' }).click();
    await expect(second.getByLabel('Пароль', { exact: true })).toBeVisible();
    await edit(page, 'Черновик переживает обновление сессии');

    await first.close();
    const next = await start(children, ['--resume', first.info.state,
      '--port', new URL(first.info.url).port], fixtureHome);
    await expect(page.getByTestId('pilot-revision')).toHaveText(revision);
    await page.getByText('Повторная авторизация', { exact: true }).click();
    await submitPassword(page, 'Обновить сессию');
    await expect(page.getByText('Сессия обновлена для владельца этой ревизии.')).toBeVisible();
    await expect(page.getByTestId('storage-status')).toHaveText('Применено в сессии');

    await second.goto(next.info.url);
    await submitPassword(second, 'Войти');
    await docs.getByRole('button', { name: 'Подтверждено через DEV-пароль' }).click();
    await second.getByText('Подтверждённая ревизия', { exact: true }).click();
    await expect(second.getByTestId('pilot-revision')).toHaveText(revision);
    await expect(second.getByTestId('pilot-digest')).toHaveText(digest);
  } finally {
    password.fill(0);
    try { await cleanup(children); }
    finally { rmSync(fixtureHome, { recursive: true }); }
  }
});

test('Professional UI keeps shell contrast and follows Reduced Motion without recoloring Preview', async ({ page }) => {
  const children: Instance[] = [];
  try {
    const h = await start(children);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(h.info.url);
    const theme = page.getByLabel('Тема оболочки');
    const password = page.getByLabel('Пароль', { exact: true });
    const signin = page.getByRole('button', { name: 'Войти', exact: true });

    async function ratio(locator: Locator, foreground: 'color' | 'borderTopColor' | 'outlineColor', backdrop: Locator = locator) {
      const [fg, bg] = await Promise.all([
        locator.evaluate((el, property) => getComputedStyle(el)[property], foreground),
        backdrop.evaluate(el => {
          for (let node: Element | null = el; node; node = node.parentElement) {
            const color = getComputedStyle(node).backgroundColor;
            if (color !== 'transparent' && color !== 'rgba(0, 0, 0, 0)') return color;
          }
          throw Error('Missing opaque background');
        }),
      ]);
      const luminance = (value: string) => value.match(/\d+/g)!.slice(0, 3).map(Number)
        .map(channel => channel / 255).map(channel =>
          channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)
        .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);
      const [a, b] = [luminance(fg), luminance(bg)].sort((x, y) => y - x);
      return (a + 0.05) / (b + 0.05);
    }

    const shell = page.locator('.zs-platform');
    for (const scheme of ['light', 'dark']) {
      await theme.selectOption(scheme);
      await expect(shell).toHaveAttribute('data-zarya-scheme', scheme);
      expect(await ratio(signin, 'color'), scheme + ' primary text').toBeGreaterThanOrEqual(4.5);
      expect(await ratio(password, 'color'), scheme + ' input text').toBeGreaterThanOrEqual(4.5);
      expect(await ratio(password, 'borderTopColor', shell), scheme + ' input border').toBeGreaterThanOrEqual(3);
      await signin.focus();
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Shift+Tab');
      await expect(password).toBeFocused();
      await expect(password).toHaveCSS('outline-style', 'solid');
      expect(await ratio(password, 'outlineColor', shell), scheme + ' input focus').toBeGreaterThanOrEqual(3);
    }

    await submitPassword(page, 'Войти');
    let release = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/commands/create-web-page-project-v1', async route => {
      await gate;
      await route.continue();
    }, { times: 1 });
    try {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.getByRole('button', { name: 'Создать проект сайта' }).press('Enter');
      const busy = page.getByTestId('storage-status');
      await expect(busy).toHaveAttribute('data-state', 'busy');
      const animation = () => busy.evaluate(el => getComputedStyle(el, '::before').animationName);
      expect(await animation()).toBe('none');
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      expect(await animation()).toBe('live-request');
    } finally { release(); }

    await page.getByRole('button', { name: 'День открытых мастерских', exact: true }).press('Enter');
    await page.getByRole('button', { name: 'Preview', exact: true }).press('Enter');
    const preview = page.getByRole('region', { name: 'Preview WebPage' }).locator('.zwp-page');
    for (const scheme of ['dark', 'light']) {
      await theme.selectOption(scheme);
      await expect(shell).toHaveAttribute('data-zarya-scheme', scheme);
      await expect(preview).toHaveCSS('background-color', 'rgb(250, 247, 239)');
      await expect(preview.getByRole('heading', { name: 'День открытых мастерских' })).toHaveCSS('color', 'rgb(37, 38, 32)');
      const currentPage = page.getByRole('navigation', { name: 'Страницы проекта' }).locator('[aria-current="page"]');
      expect(await ratio(currentPage, 'color'), scheme + ' active page text').toBeGreaterThanOrEqual(4.5);
    }
  } finally { await cleanup(children); }
});

for (const width of [1440, 768, 390, 320]) {
  test('durable site restores ordered navigation and three pinned pages at ' + width, async ({ browser, page }, info) => {
    const children: Instance[] = [];
    try {
      const server = await start(children, width === 1440 ? ['--test-drop-site'] : []);
      await page.setViewportSize({ width, height: 900 });
      await enter(page, server);
      await create(page);
      const save = async (target: Page) => {
        const response = target.waitForResponse(r => r.url().endsWith('/commands/save-web-page-v1'));
        await target.getByRole('button', { name: 'Сохранить', exact: true }).press('Enter');
        await expect(target.getByTestId('storage-status')).toHaveText('Сохранено');
        return (await (await response).json()).result.receipt;
      };
      await edit(page, 'Подтверждённый Hero 1', 'Основной текст первой страницы');
      const first = await save(page);
      await page.getByRole('button', { name: 'Добавить страницу' }).press('Enter');
      await expect(page.getByRole('button', { name: 'Вторая страница события' })).toHaveAttribute('aria-current', 'page');
      await edit(page, 'Подтверждённый Hero 2', 'Основной текст второй страницы');
      const second = await save(page);
      const thirdResponse = page.waitForResponse(r => r.url().endsWith('/commands/add-web-page-document-v1'));
      await page.getByRole('button', { name: 'Добавить страницу' }).press('Enter');
      await expect(page.getByRole('button', { name: 'Страница события 3' })).toHaveAttribute('aria-current', 'page');
      const third = (await (await thirdResponse).json()).result.receipt;

      await page.getByRole('button', { name: 'Структура сайта', exact: true }).press('Enter');
      const theme = page.getByLabel('Тема оболочки');
      await theme.selectOption('dark');
      await expect(page.locator('.zs-platform')).toHaveAttribute('data-zarya-scheme', 'dark');
      await theme.selectOption('light');
      await expect(page.locator('.zs-platform')).toHaveAttribute('data-zarya-scheme', 'light');
      await page.emulateMedia({ colorScheme: 'dark' });
      await theme.selectOption('system');
      await expect(page.locator('.zs-platform')).toHaveAttribute('data-zarya-mode', 'system');
      await expect(page.locator('.zs-platform')).toHaveAttribute('data-zarya-scheme', 'dark');
      const row = (title: string) => page.getByRole('listitem').filter({ has: page.getByRole('textbox', { name: 'Название' }) })
        .filter({ has: page.locator('input[value="' + title + '"]') });
      const setup = async (title: string, label: string, slug: string) => {
        const item = row(title);
        await item.getByLabel('Slug').fill(slug);
        await item.getByLabel('Название').fill(label);
      };
      await setup('Подтверждённый Hero 1', 'Открытие', ' Event ');
      await setup('Подтверждённый Hero 2', 'Программа', 'schedule');
      await setup('Страница события 3', 'Участники', ' Schedule ');
      const participants = row('Участники').getByRole('textbox', { name: 'Slug' });
      const saveStructure = page.getByRole('button', { name: 'Сохранить структуру' });
      await expect(participants).toHaveAccessibleDescription(/уже используется/);
      await expect(saveStructure).toBeDisabled();
      await participants.fill('../api');
      await expect(participants).toHaveAccessibleDescription(/например event-program/);
      await expect(saveStructure).toBeDisabled();
      await participants.fill('people');
      const home = row('Программа');
      await home.getByRole('radio', { name: 'Главная' }).check();
      while (await home.getByRole('button', { name: 'Выше', exact: true }).isEnabled()) {
        await home.getByRole('button', { name: 'Выше', exact: true }).press('Enter');
        await expect(home).toBeFocused();
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      const order = await page.getByRole('list', { name: 'Порядок страниц' }).getByRole('textbox', { name: 'Название' })
        .evaluateAll(nodes => nodes.map(node => (node as HTMLInputElement).value));
      expect(order[0]).toBe('Программа');
      await expect(page.getByTestId('storage-status')).toHaveCount(0);
      const receiptEvent = page.waitForResponse(r => r.ok() && r.url().endsWith((width === 1440 ? '/status/' : '/commands/') + 'save-site-manifest-v1'));
      let refusedStatusBytes: string | null = null;
      await page.getByRole('button', { name: 'Сохранить структуру' }).press('Enter');
      if (width === 1440) {
        await expect(page.getByTestId('storage-status')).toContainText('Исход сохранения неизвестен');
        await expect(row('Программа').getByLabel('Slug')).toHaveValue('schedule');
        await page.getByRole('button', { name: 'Вернуться в Editor' }).press('Enter');
        await edit(page, 'Правка после отправки структуры');
        await page.getByRole('button', { name: 'Структура сайта', exact: true }).press('Enter');
        const reconcile = page.getByRole('button', { name: 'Проверить receipt' });
        await page.route('**/status/save-site-manifest-v1', async route => {
          refusedStatusBytes = route.request().postData();
          await route.fulfill({ status: 503, json: {
            scope: 'C_WEB_PAGE_WORKSPACE_TEST_ONLY', error: 'C_CAPACITY', outcome: 'UNKNOWN_OUTCOME',
          } });
        }, { times: 1 });
        await reconcile.press('Enter');
        await expect(page.getByTestId('storage-status')).toContainText('Исход сохранения неизвестен');
        await expect(saveStructure).toBeDisabled();
        await reconcile.press('Enter');
        await expect(page.getByTestId('storage-status')).toContainText('результат восстановлен по receipt');
        await page.getByRole('button', { name: 'Вернуться в Editor' }).press('Enter');
        await page.getByRole('button', { name: 'Preview', exact: true }).press('Enter');
        await expect(page.getByRole('region', { name: 'Preview WebPage' })
          .getByRole('heading', { name: 'Правка после отправки структуры' })).toBeVisible();
      } else {
        await expect(page.getByTestId('storage-status')).toHaveText('Структура сохранена');
      }
      const receiptResponse = await receiptEvent;
      if (width === 1440) expect(receiptResponse.request().postData()).toBe(refusedStatusBytes);
      const saved = (await receiptResponse.json()).result.receipt;
      expect(saved.site.homeDocumentId).toBe(second.document.documentId);
      expect(saved.site.pages.map((entry: { title: string }) => entry.title)).toEqual(order);
      const docs = new Map([first, second, third].map(receipt => [receipt.document.documentId, receipt.document]));
      for (const entry of saved.site.pages) {
        const doc = docs.get(entry.documentId)!;
        expect(entry.revisionId).toBe(doc.revisionId);
        expect(entry.sha256).toBe(doc.sha256);
      }
      await page.close();
      await server.close();

      const restarted = await start(children, ['--resume', server.info.state]);
      const fresh = await browser.newPage({ viewport: { width, height: 900 } });
      await enter(fresh, restarted);
      let releaseRead = () => {};
      if (width === 1440) {
        const held = new Promise<void>(resolve => { releaseRead = resolve; });
        await fresh.route('**/commands/read-site-manifest-v1', async route => {
          await held;
          await route.continue();
        }, { times: 1 });
      }
      const read = fresh.waitForResponse(r => r.url().endsWith('/commands/read-site-manifest-v1'));
      await fresh.getByRole('button', { name: 'Открыть структуру сайта' }).press('Enter');
      if (width === 1440) {
        try {
          await expect(fresh.getByText('Читаем подтверждённую структуру…')).toBeVisible();
          await expect(fresh.getByText(/Структура по умолчанию/)).toHaveCount(0);
          await expect(fresh.getByRole('textbox', { name: 'Slug' })).toHaveCount(0);
          await expect(fresh.getByRole('button', { name: 'Добавить страницу' })).toBeDisabled();
        } finally { releaseRead(); }
      }
      const reopened = (await (await read).json()).result;
      expect(reopened.projectRevision.id).toBe(saved.revision.id);
      expect(reopened.site).toEqual(saved.site);
      await expect(fresh.getByText('Открыта подтверждённая структура сайта.')).toBeVisible();
      await expect(fresh.getByRole('button', { name: 'Preview сайта', exact: true })).toBeEnabled();
      await evidence(fresh, info, 'persisted-workspace-' + width);

      await fresh.getByRole('button', { name: 'Preview сайта', exact: true }).press('Enter');
      const site = fresh.getByRole('region', { name: 'Preview сайта' });
      await expect(site.locator('article').getByRole('heading', { name: 'Подтверждённый Hero 2' })).toBeVisible();
      await site.getByRole('link', { name: 'Открытие' }).press('Enter');
      await expect(fresh).toHaveURL(/#\/event$/);
      await expect(site.locator('article').getByText('Основной текст первой страницы')).toBeVisible();
      await site.getByRole('link', { name: 'Участники' }).press('Enter');
      await expect(fresh).toHaveURL(/#\/people$/);
      await expect(site.locator('article').getByRole('heading', { name: 'Страница события 3' })).toBeVisible();
      await evidence(fresh, info, 'persisted-preview-' + width);
      await site.getByRole('link', { name: 'Открытие' }).press('Enter');
      const editPreviewPage = site.getByRole('button', { name: 'Редактировать эту страницу' });
      await expect(editPreviewPage).toBeEnabled();
      await editPreviewPage.press('Enter');
      await fresh.getByText('Подтверждённая ревизия', { exact: true }).click();
      await expect(fresh.getByTestId('pilot-revision')).toHaveText(first.document.revisionId);
      await expect(fresh.getByTestId('pilot-digest')).toHaveText(first.document.sha256);
      await edit(fresh, 'Следующая ревизия Hero');
      const next = await save(fresh);
      expect(next.parentRevisionId).toBe(saved.revision.id);
      expect(next.document.revisionId).not.toBe(first.document.revisionId);
      await evidence(fresh, info, 'persisted-editor-' + width);
      expect(await fresh.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await fresh.close();
    } finally { await cleanup(children); }
  });
}

test('concurrent site write leaves a stale structure draft visible without automatic retry', async ({ browser, page }) => {
  const children: Instance[] = [];
  try {
    const server = await start(children);
    await enter(page, server);
    await create(page);
    await page.getByRole('button', { name: 'Структура сайта', exact: true }).press('Enter');
    const other = await browser.newPage();
    await enter(other, server);
    await other.getByRole('button', { name: 'День открытых мастерских', exact: true }).press('Enter');
    await edit(other, 'Локальная правка Hero');
    await other.getByRole('button', { name: 'Структура сайта', exact: true }).press('Enter');
    const pageFields = (p: Page) => p.getByRole('list', { name: 'Порядок страниц' });
    await pageFields(page).getByLabel('Slug').fill('winner');
    await page.getByRole('button', { name: 'Сохранить структуру' }).press('Enter');
    await expect(page.getByTestId('storage-status')).toHaveText('Структура сохранена');
    await pageFields(other).getByLabel('Slug').fill('my-draft');
    let attempts = 0;
    other.on('request', request => { if (request.url().endsWith('/commands/save-site-manifest-v1')) attempts++; });
    await other.getByRole('button', { name: 'Сохранить структуру' }).press('Enter');
    await expect(other.getByTestId('storage-status')).toContainText('Конфликт ревизий');
    await expect(pageFields(other).getByLabel('Slug')).toHaveValue('my-draft');
    await expect(other.getByRole('button', { name: 'Сохранить структуру' })).toBeDisabled();
    await other.getByRole('button', { name: 'К Workspace' }).press('Enter');
    const leave = other.getByRole('dialog', { name: 'Выйти в Мои документы?' });
    const copy = JSON.parse(await leave.getByRole('textbox', { name: 'Правки для ручного копирования' }).inputValue());
    expect(copy.documents).toHaveLength(1);
    const id = copy.documents[0].documentId;
    expect(copy.documents[0].hero.heading).toBe('Локальная правка Hero');
    expect(copy.structure.pages[id].slug).toBe('my-draft');
    await other.keyboard.press('Escape');
    await expect(pageFields(other).getByLabel('Slug')).toHaveValue('my-draft');
    expect(attempts).toBe(1);
    await other.close();
  } finally { await cleanup(children); }
});

test('a full queue on the initial site save permits one manual retry on the same CAS', async ({ page }) => {
  const children: Instance[] = [];
  try {
    const server = await start(children);
    await enter(page, server);
    await create(page);
    await page.getByRole('button', { name: 'Структура сайта', exact: true }).press('Enter');
    const slug = page.getByRole('textbox', { name: 'Slug' });
    await slug.fill('draft');
    const save = page.getByRole('button', { name: 'Сохранить структуру' });
    const status = page.getByTestId('storage-status');

    const writes: string[] = [];
    const statusRequests: string[] = [];
    page.on('request', request => {
      if (request.url().endsWith('/commands/save-site-manifest-v1')) writes.push(request.postData() ?? '');
      if (request.url().endsWith('/status/save-site-manifest-v1')) statusRequests.push(request.url());
    });
    await page.route('**/commands/save-site-manifest-v1', route => route.fulfill({ status: 503, json: {
      scope: 'C_WEB_PAGE_WORKSPACE_TEST_ONLY', error: 'C_CAPACITY', outcome: 'UNKNOWN_OUTCOME',
    } }), { times: 1 });
    await save.press('Enter');
    await expect(status).toContainText('Очередь занята');
    await expect(slug).toHaveValue('draft');
    await expect(save).toBeEnabled();
    await expect(page.getByRole('button', { name: 'Проверить receipt' })).toHaveCount(0);
    expect(writes).toHaveLength(1);
    expect(statusRequests).toEqual([]);

    await slug.fill('draft-revised');
    const accepted = page.waitForResponse(r => r.ok() && r.url().endsWith('/commands/save-site-manifest-v1'));
    await save.press('Enter');
    await expect(status).toHaveText('Структура сохранена');
    expect(writes).toHaveLength(2);
    expect(statusRequests).toEqual([]);
    const [first, second] = writes.map(bytes => JSON.parse(bytes));
    expect(second.expectedRevision).toEqual(first.expectedRevision);
    const receipt = (await (await accepted).json()).result.receipt;
    expect(receipt.parentRevisionId).toBe(first.expectedRevision.id);
    expect(receipt.site.pages[0].slug).toBe('draft-revised');
  } finally { await cleanup(children); }
});

for (const width of [1440, 768, 390, 320]) {
  test('shared site shell survives restart with unchanged page pins at ' + width, async ({ browser, page }, info) => {
    const children: Instance[] = [];
    const usesSheet = width <= 800;
    try {
      await page.setViewportSize({ width, height: 900 });
      const server = await start(children, width === 1440 ? ['--test-drop-shell'] : []);
      await enter(page, server);
      await create(page);
      const pageNavigation = page.getByRole('navigation', { name: 'Страницы проекта' });
      for (const title of ['Вторая страница события', 'Страница события 3']) {
        await pageNavigation.getByRole('button', { name: 'Добавить страницу' }).click();
        await expect(pageNavigation.getByRole('button', { name: title })).toHaveAttribute('aria-current', 'page');
      }
      await pageNavigation.getByRole('button', { name: 'Структура сайта' }).click();
      const pages = page.getByRole('list', { name: 'Порядок страниц' });
      const titles = ['День открытых мастерских', 'Вторая страница события', 'Страница события 3'];
      const row = (title: string) => pages.getByRole('listitem').filter({ has: page.locator('input[value="' + title + '"]') });
      for (const [index, slug] of ['workshops', 'program', 'people'].entries()) {
        await row(titles[index]).getByLabel('Slug').fill(slug);
      }
      await row(titles[0]).getByRole('radio', { name: 'Главная' }).check();
      const firstSiteResponse = page.waitForResponse(r => r.url().endsWith('/commands/save-site-manifest-v1'));
      await page.getByRole('button', { name: 'Сохранить структуру' }).click();
      const firstSite = (await (await firstSiteResponse).json()).result.receipt;
      await expect(page.getByText('Открыта подтверждённая структура сайта.')).toBeVisible();
      await page.getByRole('button', { name: 'Вернуться в Editor' }).click();
      const canvas = page.getByRole('region', { name: 'Canvas WebPage' });
      await canvas.getByRole('button', { name: 'Выбрать Header' }).click();
      const inspector = usesSheet ? page.getByRole('dialog', { name: 'Inspector' }) : page.getByRole('complementary', { name: 'Inspector WebPage' });
      await expect(inspector.getByText('Нет изменений.')).toBeVisible();
      await expect(inspector.getByRole('button', { name: 'Отменить изменения Site Shell' })).toBeDisabled();
      if (usesSheet) {
        await page.keyboard.press('Escape');
        await expect(canvas.getByRole('button', { name: 'Выбрать Header' })).toBeFocused();
        await canvas.getByRole('button', { name: 'Выбрать Header' }).press('Enter');
      }
      await inspector.getByLabel('Название сайта').fill('Открытая студия');
      const links = inspector.getByRole('list', { name: 'Ссылки Header' });
      await links.getByRole('listitem').filter({ hasText: titles[1] }).getByRole('button', { name: 'Убрать' }).click();
      await inspector.getByLabel('Целевая страница').selectOption({ label: titles[1] });
      await inspector.getByRole('button', { name: 'Добавить ссылку' }).click();
      const reordered = links.getByRole('listitem').filter({ hasText: titles[1] });
      await reordered.getByRole('button', { name: 'Выше' }).click();
      await reordered.getByRole('button', { name: 'Выше' }).press('Enter');
      await expect(reordered).toBeFocused();
      await expect(links.getByRole('listitem').first()).toContainText(titles[1]);
      await expect(inspector.getByRole('region', { name: 'Затронутые страницы' }).getByRole('list').first().getByRole('listitem')).toHaveCount(3);
      if (usesSheet) {
        await page.keyboard.press('Escape');
        await page.getByRole('button', { name: 'Слои', exact: true }).press('Enter');
      }
      await page.getByRole('navigation', { name: 'Слои страницы' }).getByRole('button', { name: 'Footer', exact: true }).press('Enter');
      await inspector.getByLabel('Текст Footer').fill('Практика открытых мастерских');
      await inspector.getByLabel('Оформление Footer').selectOption('accent');
      await inspector.getByLabel('Целевая страница').selectOption({ label: titles[2] });
      await inspector.getByRole('button', { name: 'Добавить ссылку' }).click();
      await expect(inspector.getByRole('button', { name: 'Сохранить Site Shell' })).toBeDisabled();
      if (usesSheet) await page.keyboard.press('Escape');
      await evidence(page, info, 'shell-editor-' + width);

      await pageNavigation.getByRole('button', { name: 'Структура сайта' }).click();
      await row(titles[1]).getByLabel('Slug').fill('agenda');
      const renamedResponse = page.waitForResponse(r => r.url().endsWith('/commands/save-site-manifest-v1'));
      await page.getByRole('button', { name: 'Сохранить структуру' }).click();
      const renamed = (await (await renamedResponse).json()).result.receipt;
      await expect(page.getByText('Открыта подтверждённая структура сайта.')).toBeVisible();
      await page.getByRole('button', { name: 'Preview сайта', exact: true }).click();
      const preview = page.getByRole('region', { name: 'Preview сайта' });
      const headerNav = preview.getByRole('navigation', { name: 'Навигация Header' });
      const footerLinks = preview.getByRole('navigation', { name: 'Ссылки Footer' });
      await expect(preview.getByText('Открытая студия', { exact: true }).first()).toBeVisible();
      await preview.getByRole('button', { name: 'Tablet', exact: true }).click();
      await expect(preview.getByRole('button', { name: 'Tablet', exact: true })).toHaveAttribute('aria-pressed', 'true');
      await preview.getByRole('button', { name: 'Mobile', exact: true }).click();
      const menu = preview.getByRole('button', { name: 'Меню сайта' });
      await menu.press('Enter');
      await expect(headerNav.getByRole('link', { name: titles[1] })).toHaveAttribute('href', '#/agenda');
      await page.keyboard.press('Escape');
      await expect(menu).toBeFocused();
      expect(await menu.evaluate(node => node.matches(':focus-visible'))).toBe(true);
      expect(await menu.evaluate(node => getComputedStyle(node).outlineColor)).toBe('rgb(135, 71, 38)');
      await page.getByLabel('Тема оболочки').selectOption('light');
      await menu.press('Enter');
      await page.keyboard.press('Escape');
      expect(await menu.evaluate(node => getComputedStyle(node).outlineColor)).toBe('rgb(135, 71, 38)');
      await menu.press('Enter');
      await headerNav.getByRole('link', { name: titles[1] }).press('Enter');
      await expect(preview.locator('article').getByRole('heading', { name: titles[1] })).toBeVisible();
      await expect(page).toHaveURL(/#\/agenda$/);
      await expect(preview.locator('footer[data-site-shell]').getByText('Практика открытых мастерских')).toBeVisible();
      await footerLinks.getByRole('link', { name: titles[2] }).press('Enter');
      await expect(preview.locator('article').getByRole('heading', { name: titles[2] })).toBeVisible();
      await preview.getByRole('link', { name: 'Открытая студия' }).press('Enter');
      await expect(preview.locator('article').getByRole('heading', { name: titles[0] })).toBeVisible();
      await evidence(page, info, 'shell-preview-' + width);
      await page.getByRole('button', { name: 'Вернуться в Editor' }).click();
      await canvas.getByRole('button', { name: 'Выбрать Header' }).click();
      await inspector.getByLabel('Подтверждаю изменение общих компонентов').check();
      const saveEvent = page.waitForResponse(r => r.url().endsWith((width === 1440 ? '/status/' : '/commands/') + 'save-site-shell-v1'));
      await inspector.getByRole('button', { name: 'Сохранить Site Shell' }).click();
      if (usesSheet) await page.keyboard.press('Escape');
      if (width === 1440) {
        await expect(page.getByTestId('storage-status')).toContainText('Исход сохранения неизвестен');
        await inspector.getByLabel('Название сайта').fill('Более свежая правка');
        await page.getByRole('button', { name: 'Проверить receipt' }).click();
        await expect(inspector.getByLabel('Название сайта')).toHaveValue('Более свежая правка');
        await expect(page.getByTestId('storage-status')).toContainText('Черновик оболочки');
      } else {
        await expect(page.getByTestId('storage-status')).toContainText('Общая оболочка сохранена');
      }
      const receipt = (await (await saveEvent).json()).result.receipt;
      expect(receipt.parentRevisionId).toBe(renamed.revision.id);
      expect(receipt.revision.id).not.toBe(renamed.revision.id);
      expect(receipt.shell.header.siteName).toBe('Открытая студия');
      await page.close();
      await server.close();

      const resumed = await start(children, ['--resume', server.info.state]);
      const fresh = await browser.newPage({ viewport: { width, height: 900 } });
      await enter(fresh, resumed);
      const readEvent = fresh.waitForResponse(r => r.url().endsWith('/commands/read-site-manifest-v1'));
      await fresh.getByRole('button', { name: 'Открыть структуру сайта' }).click();
      const read = (await (await readEvent).json()).result;
      expect(read.shell).toEqual(receipt.shell);
      expect(read.site).toEqual(renamed.site);
      expect(read.projectRevision.id).toBe(receipt.revision.id);
      for (const pin of firstSite.site.pages) {
        const after = read.site.pages.find((entry: { documentId: string }) => entry.documentId === pin.documentId);
        expect(after.sha256).toBe(pin.sha256);
        expect(after.revisionId).toBe(pin.revisionId);
      }
      await expect(fresh.getByText('Открыта подтверждённая структура сайта.')).toBeVisible();
      await evidence(fresh, info, 'shell-reopened-' + width);
      await fresh.getByRole('button', { name: 'Вернуться в Editor' }).click();
      await fresh.getByRole('region', { name: 'Canvas WebPage' }).getByRole('button', { name: 'Выбрать Header' }).click();
      const properties = usesSheet ? fresh.getByRole('dialog', { name: 'Inspector' }) : fresh.getByRole('complementary', { name: 'Inspector WebPage' });
      await properties.getByLabel('Название сайта').fill('Открытая студия 2');
      await properties.getByLabel('Подтверждаю изменение общих компонентов').check();
      const nextEvent = fresh.waitForResponse(r => r.url().endsWith('/commands/save-site-shell-v1'));
      await properties.getByRole('button', { name: 'Сохранить Site Shell' }).click();
      const next = (await (await nextEvent).json()).result.receipt;
      expect(next.parentRevisionId).toBe(receipt.revision.id);
      expect(next.shell.header.siteName).toBe('Открытая студия 2');
      expect(await fresh.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await fresh.close();
    } finally { await cleanup(children); }
  });
}

test('Shell queue refusal permits an explicit same-CAS save and a later conflict preserves every draft', async ({ page, browser }) => {
  const children: Instance[] = [];
  try {
    const server = await start(children);
    await enter(page, server);
    await create(page);
    const goToStructure = (target: Page) => target.getByRole('button', { name: 'Структура сайта', exact: true }).click();
    const editor = (target: Page) => target.getByRole('button', { name: 'Вернуться в Editor' }).click();
    const shellInspector = async (target: Page) => {
      await target.getByRole('region', { name: 'Canvas WebPage' }).getByRole('button', { name: 'Выбрать Header' }).click();
      return target.getByRole('complementary', { name: 'Inspector WebPage' });
    };
    await goToStructure(page);
    await page.getByRole('button', { name: 'Сохранить структуру' }).click();
    await expect(page.getByText('Открыта подтверждённая структура сайта.')).toBeVisible();
    await editor(page);
    const inspector = await shellInspector(page);
    const name = inspector.getByLabel('Название сайта');
    const approve = inspector.getByLabel('Подтверждаю изменение общих компонентов');
    const save = inspector.getByRole('button', { name: 'Сохранить Site Shell' });
    await name.fill('Сохранённая оболочка');
    await approve.check();
    const posts: string[] = [];
    page.on('request', request => {
      if (request.url().endsWith('/commands/save-site-shell-v1')) posts.push(request.postData() ?? '');
    });
    await page.route('**/commands/save-site-shell-v1', route => route.fulfill({ status: 503, json: {
      scope: 'C_WEB_PAGE_WORKSPACE_TEST_ONLY', error: 'C_CAPACITY', outcome: 'UNKNOWN_OUTCOME',
    } }), { times: 1 });
    await save.click();
    await expect(page.getByTestId('storage-status')).toContainText('Очередь занята');
    await expect(name).toHaveValue('Сохранённая оболочка');
    await expect(page.getByRole('button', { name: 'Проверить receipt' })).toHaveCount(0);
    await expect(save).toBeEnabled();
    expect(posts).toHaveLength(1);
    await save.click();
    await expect(page.getByTestId('storage-status')).toHaveText('Общая оболочка сохранена');
    expect(posts).toHaveLength(2);
    expect(JSON.parse(posts[0]).expectedRevision).toEqual(JSON.parse(posts[1]).expectedRevision);

    await goToStructure(page);
    await page.getByLabel('Slug').fill('local-draft');
    await editor(page);
    await edit(page, 'Черновик Hero');
    await shellInspector(page);
    await name.fill('Черновик оболочки');
    await approve.check();

    const other = await browser.newPage();
    await enter(other, server);
    await other.getByRole('button', { name: 'День открытых мастерских', exact: true }).click();
    await edit(other, 'Сохранено в другой вкладке');
    await other.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect(other.getByTestId('storage-status')).toHaveText('Сохранено');
    await save.click();
    await expect(page.getByTestId('storage-status')).toHaveText('Конфликт ревизий');
    await expect(name).toHaveValue('Черновик оболочки');
    await expect(save).toBeDisabled();
    await page.getByRole('button', { name: 'К Workspace' }).click();
    const dialog = page.getByRole('dialog', { name: 'Выйти в Мои документы?' });
    const copy = JSON.parse(await dialog.getByRole('textbox', { name: 'Правки для ручного копирования' }).inputValue());
    expect(copy.shell.header.siteName).toBe('Черновик оболочки');
    expect(copy.documents[0].hero.heading).toBe('Черновик Hero');
    expect(copy.structure.pages[copy.documents[0].documentId].slug).toBe('local-draft');
    await page.keyboard.press('Escape');
    await expect(name).toHaveValue('Черновик оболочки');
    expect(posts).toHaveLength(3);
    await other.close();
  } finally { await cleanup(children); }
});

for (const width of [1440, 768, 390, 320]) {
  test(`component sections survive Save/Reopen on ${width}px`, async ({ browser, page }, info) => {
    const children: Instance[] = [];
    try {
      await page.setViewportSize({ width, height: 900 });
      const first = await start(children, ['--test-drop-edit']);
      await enter(page, first);
      await create(page);
      const canvas = page.getByRole('region', { name: 'Canvas WebPage' });
      const inspector = width <= 800 ? page.getByRole('dialog', { name: 'Inspector' })
        : page.getByRole('complementary', { name: 'Inspector WebPage' });
      const layers = page.getByRole('navigation', { name: 'Слои страницы' });
      const layerTools = page.getByRole('button', { name: 'Слои', exact: true });
      const closeInspector = async () => { if (width <= 800) await page.keyboard.press('Escape'); };
      for (const title of ['Описание события', 'Следующие шаги']) {
        if (width <= 800) await layerTools.click();
        await page.getByRole('button', { name: 'Добавить секцию «Текст»' }).click();
        await inspector.getByLabel(/^Заголовок секции/).fill(title);
        const field = inspector.getByLabel(/^Текст секции/);
        await field.fill('<invalid>');
        await inspector.getByRole('button', { name: 'Применить', exact: true }).click();
        await expect(field).toHaveAttribute('aria-invalid', 'true');
        await expect(field).toHaveAccessibleDescription('Введите от 1 до 500 символов обычного текста без переносов строк и угловых скобок.');
        await expect(page.getByRole('button', { name: 'Сохранить', exact: true })).toBeDisabled();
        await field.fill('Текст · é · 🌅');
        await inspector.getByRole('button', { name: 'Применить', exact: true }).click();
        await closeInspector();
        await expect(canvas.getByRole('button', { name: title, exact: true })).toBeVisible();
      }
      // Canvas keyboard selection and stable section order.
      await canvas.getByRole('button', { name: 'Следующие шаги' }).press('Enter');
      await inspector.getByRole('button', { name: 'Секция выше' }).press('Enter');
      await expect(inspector.getByLabel(/^Заголовок секции/)).toBeFocused();
      await closeInspector();
      if (width <= 800) await expect(canvas.getByRole('button', { name: 'Следующие шаги' })).toBeFocused();
      const sections = canvas.locator('[data-section-id]');
      await expect(sections.locator('h4')).toHaveText(['Следующие шаги', 'Описание события']);
      await page.getByRole('button', { name: 'Undo', exact: true }).click();
      await expect(sections.locator('h4')).toHaveText(['Описание события', 'Следующие шаги']);
      await page.getByRole('button', { name: 'Redo', exact: true }).click();
      if (width <= 800) await layerTools.click();
      await layers.getByRole('button', { name: 'Описание события' }).click();
      await inspector.getByRole('button', { name: 'Удалить секцию' }).click();
      await expect(inspector.getByRole('button', { name: 'Оставить секцию' })).toBeFocused();
      await inspector.getByRole('button', { name: 'Оставить секцию' }).click();
      await inspector.getByRole('button', { name: 'Удалить секцию' }).click();
      await inspector.getByRole('button', { name: 'Подтвердить удаление' }).click();
      await closeInspector();
      await expect(sections).toHaveCount(1);
      await page.getByRole('button', { name: 'Undo', exact: true }).click();
      await expect(sections.locator('h4')).toHaveText(['Следующие шаги', 'Описание события']);
      await canvas.getByRole('button', { name: 'Следующие шаги' }).press('Enter');
      await expect(inspector.getByLabel(/^Заголовок секции/)).toHaveValue('Следующие шаги');
      await evidence(page, info, 'section-editor-' + width);
      await closeInspector();

      await page.getByRole('button', { name: 'Preview', exact: true }).click();
      const preview = page.getByRole('region', { name: 'Preview WebPage' });
      for (const device of ['Desktop', 'Tablet', 'Mobile']) {
        await page.getByRole('button', { name: device, exact: true }).click();
        await expect(preview.locator('[data-viewport]')).toHaveAttribute('data-viewport', device);
        await expect(preview.locator('[data-section-id] h4')).toHaveText(['Следующие шаги', 'Описание события']);
        await expect(preview.locator('[data-section-id] button')).toHaveCount(0);
      }
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await evidence(page, info, 'section-preview-' + width);
      await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
      await expect(page.getByTestId('storage-status')).toContainText('Исход сохранения неизвестен');
      const recovered = page.waitForResponse(response => response.url().endsWith('/status/save-web-page-v2'));
      await page.getByRole('button', { name: /Проверить receipt/ }).click();
      const result = (await (await recovered).json()).result;
      const document = result.receipt.document;
      expect(document.contract).toBe('0.2');
      await expect(page.getByTestId('pilot-revision')).toHaveText(document.revisionId);
      await expect(page.getByTestId('pilot-digest')).toHaveText(document.sha256);
      await page.close();
      await first.close();

      const restarted = await start(children, ['--resume', first.info.state]);
      const reopened = await browser.newPage({ viewport: { width, height: 900 } });
      await enter(reopened, restarted);
      const read = reopened.waitForResponse(response => response.url().endsWith('/commands/read-web-page-v1'));
      await reopened.getByRole('region', { name: 'Мои документы' }).getByRole('button', { name: 'День открытых мастерских' }).click();
      const readDocument = (await (await read).json()).result.document;
      expect(pinned(readDocument)).toEqual(pinned(document));
      await expect(reopened.getByTestId('pilot-revision')).toHaveText(document.revisionId);
      await expect(reopened.getByTestId('pilot-digest')).toHaveText(document.sha256);
      await reopened.getByRole('button', { name: 'Preview', exact: true }).click();
      const restored = reopened.getByRole('region', { name: 'Preview WebPage' });
      await expect(restored.locator('[data-section-id] h4')).toHaveText(['Следующие шаги', 'Описание события']);
      await expect(restored.locator('[data-section-id] p')).toHaveText(['Текст · é · 🌅', 'Текст · é · 🌅']);
      await evidence(reopened, info, 'sections-reopened-' + width);
      await reopened.close();
    } finally {
      await cleanup(children);
    }
  });
}

test('component CAS conflict keeps the local edit visible without retry', async ({ browser, page }) => {
  const children: Instance[] = [];
  try {
    const first = await start(children);
    await enter(page, first);
    await create(page);
    const second = await browser.newPage();
    await enter(second, first);
    await second.getByRole('region', { name: 'Мои документы' }).getByRole('button', { name: 'День открытых мастерских' }).click();
    for (const [tab, title] of [[page, 'Подтверждённая секция'], [second, 'Конфликтующая секция']] as const) {
      await tab.getByRole('button', { name: 'Добавить секцию «Текст»' }).click();
      await tab.getByLabel(/^Заголовок секции/).fill(title);
      await tab.getByRole('button', { name: 'Применить', exact: true }).click();
      await tab.getByRole('button', { name: 'Сохранить', exact: true }).click();
    }
    await expect(page.getByTestId('storage-status')).toHaveText('Сохранено');
    await expect(second.getByTestId('storage-status')).toContainText('Конфликт ревизий');
    await expect(second.getByLabel(/^Заголовок секции/)).toHaveValue('Конфликтующая секция');
    await second.getByLabel(/^Заголовок секции/).fill('Уточнённый черновик');
    const sectionId = await second.getByRole('region', { name: 'Canvas WebPage' }).locator('[data-section-id]').getAttribute('data-section-id');
    await second.getByRole('button', { name: 'К Workspace' }).click();
    const exit = second.getByRole('dialog', { name: 'Выйти в Мои документы?' });
    const [backup] = JSON.parse(await exit.getByRole('textbox', { name: 'Правки для ручного копирования' }).inputValue());
    expect(backup.sections[0]).toMatchObject({ id: sectionId, heading: 'Уточнённый черновик' });
    await second.keyboard.press('Escape');
    await expect(second.getByLabel(/^Заголовок секции/)).toHaveValue('Уточнённый черновик');
    await expect(second.getByRole('button', { name: 'Сохранить', exact: true })).toBeDisabled();
    await second.close();
  } finally { await cleanup(children); }
});

test('mixed WebPage versions keep the shell and page A pin while page B recovers a late receipt', async ({ page, browser }, info) => {
  const children: Instance[] = [];
  try {
    const server = await start(children, ['--test-drop-edit']);
    await enter(page, server);
    await create(page);
    const nav = page.getByRole('navigation', { name: 'Страницы проекта' });
    const canvas = page.getByRole('region', { name: 'Canvas WebPage' });
    const inspector = page.getByRole('complementary', { name: 'Inspector WebPage' });
    const storage = page.getByTestId('storage-status');
    const legacy = await page.getByTestId('pilot-revision').textContent();
    const legacyDigest = await page.getByTestId('pilot-digest').textContent();
    await nav.getByRole('button', { name: 'Добавить страницу' }).click();
    await expect(nav.getByRole('button', { name: 'Вторая страница события' })).toHaveAttribute('aria-current', 'page');
    await nav.getByRole('button', { name: 'Структура сайта', exact: true }).click();
    const pageRow = (title: string) => page.getByRole('list', { name: 'Порядок страниц' }).getByRole('listitem')
      .filter({ has: page.locator('input[value="' + title + '"]') });
    await pageRow('День открытых мастерских').getByRole('radio', { name: 'Главная' }).check();
    await pageRow('Вторая страница события').getByLabel('Slug').fill('program-b');
    await page.getByRole('button', { name: 'Сохранить структуру' }).click();
    await expect(storage).toHaveText('Структура сохранена');
    await page.getByRole('button', { name: 'Вернуться в Editor' }).click();
    await canvas.getByRole('button', { name: 'Выбрать Header' }).click();
    await inspector.getByLabel('Название сайта').fill('Общая студия');
    await inspector.getByLabel('Подтверждаю изменение общих компонентов').check();
    await inspector.getByRole('button', { name: 'Сохранить Site Shell' }).click();
    await expect(storage).toHaveText('Общая оболочка сохранена');

    await nav.getByRole('button', { name: 'День открытых мастерских' }).click();
    await page.getByRole('navigation', { name: 'Слои страницы' }).getByRole('button', { name: 'Hero', exact: true }).click();
    await inspector.getByLabel(/^Заголовок/).fill('Неприменённый Hero A');
    await nav.getByRole('button', { name: 'Вторая страница события' }).click();
    for (const text of ['Первый', 'Второй']) {
      await page.getByRole('button', { name: 'Добавить секцию «Текст»' }).click();
      await inspector.getByLabel(/^Заголовок секции/).fill('Одинаковый заголовок');
      await inspector.getByLabel(/^Текст секции/).fill(text);
      await inspector.getByRole('button', { name: 'Применить', exact: true }).click();
    }
    const sectionIds = () => canvas.locator('[data-section-id]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-section-id')));
    const duplicateLayers = page.getByRole('navigation', { name: 'Слои страницы' }).getByRole('button', { name: 'Одинаковый заголовок' });
    await expect(duplicateLayers.nth(0)).toHaveAccessibleDescription('Текстовая секция 1 из 2');
    await expect(canvas.getByRole('button', { name: 'Одинаковый заголовок' }).nth(1)).toHaveAccessibleDescription('Текстовая секция 2 из 2');
    const [firstId, secondId] = await sectionIds();
    expect(firstId).not.toBe(secondId);
    await inspector.getByRole('button', { name: 'Секция выше' }).press('Enter');
    expect(await sectionIds()).toEqual([secondId, firstId]);
    await expect(canvas.locator('[data-selected=true][data-section-id]')).toHaveAttribute('data-section-id', secondId!);

    let attempts = 0;
    page.on('request', request => { if (request.url().endsWith('/commands/save-web-page-v2')) attempts++; });
    await page.route('**/commands/save-web-page-v2', route => route.fulfill({ status: 503, json: {
      scope: 'C_WEB_PAGE_WORKSPACE_TEST_ONLY', error: 'C_CAPACITY', outcome: 'UNKNOWN_OUTCOME',
    } }), { times: 1 });
    const save = page.getByRole('button', { name: 'Сохранить', exact: true });
    await save.click();
    await expect(storage).toContainText('Очередь занята');
    await expect(save).toBeEnabled();
    expect(attempts).toBe(1);

    await save.click();
    await expect(storage).toContainText('Исход сохранения неизвестен');
    await inspector.getByLabel(/^Текст секции/).fill('Более свежий текст B');
    await expect(save).toBeDisabled();
    const statusResponse = page.waitForResponse(r => r.url().endsWith('/status/save-web-page-v2') && r.ok());
    await page.getByRole('button', { name: 'Проверить receipt' }).click();
    const recovered = (await (await statusResponse).json()).result.receipt;
    expect(recovered.document.contract).toBe('0.2');
    await expect(storage).toContainText('предыдущая ревизия подтверждена');
    await expect(inspector.getByLabel(/^Текст секции/)).toHaveValue('Более свежий текст B');
    expect(attempts).toBe(2);
    await inspector.getByRole('button', { name: 'Применить', exact: true }).click();
    const finalResponse = page.waitForResponse(r => r.url().endsWith('/commands/save-web-page-v2') && r.ok());
    await save.click();
    const final = (await (await finalResponse).json()).result.receipt;
    await expect(storage).toHaveText('Сохранено');
    await nav.getByRole('button', { name: 'День открытых мастерских' }).click();
    await expect(inspector.getByLabel(/^Заголовок/)).toHaveValue('Неприменённый Hero A');
    await expect(page.getByTestId('pilot-revision')).toHaveText(legacy!);
    await expect(page.getByTestId('pilot-digest')).toHaveText(legacyDigest!);

    await page.close();
    await server.close();
    const resumed = await start(children, ['--resume', server.info.state]);
    const fresh = await browser.newPage();
    await enter(fresh, resumed);
    const read = fresh.waitForResponse(r => r.url().endsWith('/commands/read-site-manifest-v1') && r.ok());
    await fresh.getByRole('button', { name: 'Открыть структуру сайта' }).click();
    const reopened = (await (await read).json()).result;
    expect(reopened.shell.header.siteName).toBe('Общая студия');
    expect(reopened.projectRevision.id).toBe(final.revision.id);
    expect(reopened.site.pages.find((entry: { revisionId: string }) => entry.revisionId === legacy)?.sha256).toBe(legacyDigest);
    expect(reopened.site.pages.find((entry: { slug: string }) => entry.slug === 'program-b')?.revisionId).toBe(final.document.revisionId);
    await fresh.getByRole('button', { name: 'Preview сайта', exact: true }).click();
    const site = fresh.getByRole('region', { name: 'Preview сайта' });
    await expect(site.getByRole('heading', { name: 'День открытых мастерских' }).first()).toBeVisible();
    await site.getByRole('link', { name: 'Вторая страница события' }).click();
    await expect(fresh).toHaveURL(/#\/program-b$/);
    const restoredSections = site.locator('[data-section-id]');
    await expect(restoredSections.locator('p')).toHaveText(['Более свежий текст B', 'Первый']);
    expect(await restoredSections.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-section-id')))).toEqual([secondId, firstId]);
    await expect(site.locator('footer')).toBeVisible();
    await evidence(fresh, info, 'mixed-page-versions');
    await fresh.close();
  } finally { await cleanup(children); }
});

for (const width of [1440,390,320]) {
  test('Fake AI reads the selected revision and preserves a local draft on ' + width, async ({ page }, info) => {
    const children: Instance[] = [];
    try {
      await page.setViewportSize({width,height:900});
      const server=await start(children,['--fake-ai']);
      await enter(page,server);
      await create(page);
      const nav=page.getByRole('navigation',{name:'Страницы проекта'});
      const first='День открытых мастерских';
      const second='Вторая страница события';
      if (width<=800) await page.getByRole('button',{name:'Слои',exact:true}).click();
      await page.getByRole('navigation',{name:'Слои страницы'}).getByRole('button',{name:'Hero',exact:true}).click();
      const inspector=width<=800?page.getByRole('dialog',{name:'Inspector'}):page.getByRole('complementary',{name:'Inspector WebPage'});
      await inspector.getByLabel(/^Заголовок/).fill('Мой неприменённый ввод');
      if(width<=800) await page.keyboard.press('Escape');
      const original={ revision:await page.getByTestId('pilot-revision').textContent(), digest:await page.getByTestId('pilot-digest').textContent() };
      const writes:string[]=[];
      page.on('request', req => { if (/\/commands\/(?:save|create|add)-/.test(req.url())) writes.push(req.url()); });
      const button=page.getByRole('button',{name:'AI Chat',exact:true});
      await button.press('Enter');
      const chat=page.getByRole('dialog',{name:'AI Chat'});
      const prompt=chat.getByLabel('Запрос');
      await expect(prompt).toBeFocused();
      await expect(chat).toContainText(first);
      await prompt.fill('Измени программу');
      const submit=chat.getByRole('button',{name:'Получить предложение'});
      await submit.click();
      await expect(chat.getByRole('alert')).toContainText('Воспользуйтесь примером запроса');
      await chat.getByRole('button',{name:'Использовать пример'}).click();
      const reply=page.waitForResponse(r=>r.url().endsWith('/proposals/hero-heading-v1')&&r.ok());
      await submit.click();
      const wire=(await (await reply).json()).result;
      expect(wire.pin.documentRevisionId).toBe(original.revision);
      expect(wire.pin.sha256).toBe(original.digest);
      const diff=chat.getByRole('region',{name:'Предложение'});
      await expect(diff).toContainText('/hero/heading');
      await expect(diff).toContainText(first);
      await expect(diff).toContainText('Открытые мастерские: программа дня');
      await expect(chat.getByRole('status')).toContainText('Валидация пройдена');
      await expect(chat.getByRole('button',{name:/Применить|Сохранить/})).toHaveCount(0);
      await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await evidence(page,info,'fake-ai-heading-'+width);
      await page.keyboard.press('Escape');
      await expect(button).toBeFocused();
      expect(writes).toHaveLength(0);
      await expect(page.getByTestId('pilot-revision')).toHaveText(original.revision!);
      await expect(page.getByTestId('pilot-digest')).toHaveText(original.digest!);
      if(width<=800) await page.getByRole('button',{name:'Inspector',exact:true}).click();
      await expect(inspector.getByLabel(/^Заголовок/)).toHaveValue('Мой неприменённый ввод');
      if(width<=800) await page.keyboard.press('Escape');
      await nav.getByRole('button',{name:'Добавить страницу'}).click();
      await expect(nav.getByRole('button',{name:second})).toHaveAttribute('aria-current','page');
      await button.click();
      await expect(chat).toContainText(second);
      await expect(chat.getByRole('region',{name:'Предложение'})).toHaveCount(0);
      await chat.getByRole('button',{name:'Использовать пример'}).click();
      await submit.click();
      await expect(chat.getByRole('region',{name:'Предложение'})).toContainText(second+' · программа');
    } finally { await cleanup(children); }
  });
}

test('Fake AI discards the late UI response and rejects a project revision changed in another tab', async ({ page,browser }) => {
  const children:Instance[]=[];
  try {
    const server=await start(children,['--fake-ai']);
    await enter(page,server);
    await create(page);
    const button=page.getByRole('button',{name:'AI Chat',exact:true});
    const chat=page.getByRole('dialog',{name:'AI Chat'});
    await expect(page.getByTestId('pilot-revision')).not.toBeEmpty();
    let seen!:()=>void;
    const held=new Promise<void>(resolve=>{seen=resolve;});
    let release!:()=>void;
    const wait=new Promise<void>(resolve=>{release=resolve;});
    await page.route('**/proposals/hero-heading-v1',async route=>{
      const origin=await route.fetch();
      seen();
      await wait;
      await route.fulfill({ response:origin }).catch(()=>{});
    },{times:1});
    try {
      await button.click();
      await chat.getByRole('button',{name:'Использовать пример'}).click();
      await chat.getByRole('button',{name:'Получить предложение'}).click();
      await held;
      await chat.getByRole('button',{name:'Закрыть'}).click();
      await expect(chat).toHaveCount(0);
    } finally { release(); }
    const other=await browser.newPage();
    await enter(other,server);
    await other.getByRole('region',{name:'Мои документы'}).getByRole('button',{name:'День открытых мастерских'}).click();
    await edit(other,'Сохранено во второй вкладке');
    await other.getByRole('button',{name:'Сохранить',exact:true}).click();
    await expect(other.getByTestId('storage-status')).toHaveText('Сохранено');
    await button.click();
    await expect(chat.getByRole('region',{name:'Предложение'})).toHaveCount(0);
    await chat.getByRole('button',{name:'Использовать пример'}).click();
    await chat.getByRole('button',{name:'Получить предложение'}).click();
    await expect(chat.getByRole('alert')).toContainText('Ревизия изменилась');
    await expect(chat.getByRole('region',{name:'Предложение'})).toHaveCount(0);
    await other.close();
  } finally { await cleanup(children); }
});

const openLibrary = (page: Page) => page.getByRole('main', { name:'Мои проекты' });
async function libraryCreate(page: Page, title: string) {
  await page.getByRole('button',{name:'Создать проект',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Создать проект'});
  await dialog.getByLabel('Название первой страницы').fill(title);
  await dialog.getByRole('button',{name:'Создать',exact:true}).click();
  await expect(openLibrary(page).getByRole('button',{name:'Открыть проект '+title,exact:true})).toBeVisible();
}
const libraryFlags=['--project-library','--fake-ai'] as const;
const safeFlags=[...libraryFlags, '--safe-apply'] as const;
const pilotPath='/c-test/web-page/v2';
const applyPath=pilotPath+'/commands/'+HEADING_APPLY;
const receiptPath=pilotPath+'/status/'+HEADING_APPLY;

async function requestProposal(page: Page) {
  await page.getByRole('button',{name:'AI Chat',exact:true}).click();
  const chat=page.getByRole('dialog',{name:'AI Chat'});
  await chat.getByRole('button',{name:'Использовать пример'}).click();
  await chat.getByRole('button',{name:'Получить предложение'}).press('Enter');
  await expect(chat.getByRole('region',{name:'Предложение'})).toBeVisible();
  return chat;
}

async function openLibraryProject(page: Page, title: string) {
  await openLibrary(page).getByRole('button',{name:'Открыть проект '+title,exact:true}).click();
  await expect(page.getByTestId('pilot-revision')).not.toBeEmpty();
}

async function apiCommand(pilot: Instance, path: string, decoder: string, handle: string, value: unknown) {
  return fetch(pilot.info.url+path,{method:'POST',headers:{Origin:pilot.info.url, Authorization:'Bearer '+handle,
    'Content-Type':'application/json','x-test-decoder-profile':decoder},body:JSON.stringify(value)});
}

async function apiLogin(pilot: Instance, role: 'owner' | 'foreign' = 'owner'): Promise<string> {
  const secret = role === 'owner' ? fixturePassword : JSON.parse(readFileSync(pilot.info.credentials,'utf8')).foreignCode;
  const endpoint = role === 'owner' ? 'dev-password' : 'claim';
  const response = await fetch(pilot.info.url+pilotPath+'/session/'+endpoint,{
    method:'POST',headers:{Origin:pilot.info.url,'Content-Type':'text/plain'},body:secret,
  });
  expect(response.status).toBe(200);
  return (await response.json()).handle;
}

test('Safe Apply changes only exact heading bytes and reconciles the same approval after restart', async ({ page }) => {
  const children:Instance[]=[];
  try {
    let pilot=await start(children,safeFlags);
    let owner=await apiLogin(pilot);
    const payload=JSON.stringify(JSON.parse(readFileSync(new URL('../../tests/fixtures/web-page/event.valid.json',import.meta.url),'utf8')),null,2)+'\n';
    const write=await apiCommand(pilot,pilotPath+'/commands/create-web-page-project-v1',WEB_PAGE_WORKSPACE_COMMAND_VERSION,owner,{
      dtoVersion:WEB_PAGE_WORKSPACE_COMMAND_VERSION,idempotencyKey:crypto.randomUUID(),payload,
    });
    expect(write.status).toBe(200);
    const created=(await write.json()).result.receipt;
    const input={ profile:HEADING_PROPOSAL_PROFILE,projectRevision:created.revision,
      documentId:created.document.documentId,documentRevisionId:created.document.revisionId,
      sha256:created.document.sha256,prompt:'Предложи новый заголовок' };
    const proposed=await apiCommand(pilot,HEADING_PROPOSAL_ROUTE,HEADING_PROPOSAL_PROFILE,owner,input);
    expect(proposed.status).toBe(200);
    const {ticket,scopeDiff}=(await proposed.json()).result;
    const approved={ticket,approved:true};
    const apply=(data: unknown, handle=owner, path=applyPath)=>apiCommand(pilot,path,HEADING_APPLY_PROFILE,handle,data);
    expect((await apply({ticket,approved:false})).status).toBe(400);
    expect((await apply({ticket,approved:true,heading:'Другое значение'})).status).toBe(400);
    const [proof,signature]=ticket.split('.');
    const altered=JSON.parse(Buffer.from(proof,'base64url').toString());
    altered.scopeDiff.after='Подменённый заголовок';
    expect((await apply({ticket:Buffer.from(JSON.stringify(altered)).toString('base64url')+'.'+signature,approved:true})).status).toBe(400);
    const foreign=await apiLogin(pilot,'foreign');
    expect((await apply(approved,foreign)).status).toBe(400);
    expect((await apply(approved,foreign,receiptPath)).status).toBe(403);
    const revoked=await apiLogin(pilot);
    expect((await fetch(pilot.info.url+pilotPath+'/session/logout',{
      method:'POST',headers:{Origin:pilot.info.url,Authorization:'Bearer '+revoked},
    })).status).toBe(200);
    expect((await apply(approved,revoked)).status).toBe(401);
    expect((await apply(approved,owner,receiptPath)).status).toBe(503);
    const commit=await apply(approved);
    expect(commit.status).toBe(200);
    const receipt=(await commit.json()).result.receipt;
    expect(receipt.replayed).toBe(false);
    expect(receipt.parentRevisionId).toBe(created.revision.id);
    const replay=await apply(approved);
    expect(replay.status).toBe(200);
    expect((await replay.json()).result.receipt).toEqual({...receipt,replayed:true});
    expect((await apiCommand(pilot,HEADING_PROPOSAL_ROUTE,HEADING_PROPOSAL_PROFILE,owner,input)).status).toBe(409);
    await pilot.close();
    pilot=await start(children,[...safeFlags,'--resume',pilot.info.state]);
    owner=await apiLogin(pilot);
    const restored=await apply(approved,owner,receiptPath);
    expect(restored.status).toBe(200);
    expect((await restored.json()).result.receipt).toEqual({...receipt,replayed:true});
    const read=await apiCommand(pilot,pilotPath+'/commands/read-web-page-v1',WEB_PAGE_COMMAND_VERSION,owner,{
      dtoVersion:WEB_PAGE_COMMAND_VERSION,projectId:receipt.revision.projectId,revision:receipt.revision,documentId:created.document.documentId,
    });
    expect(read.status).toBe(200);
    const saved=(await read.json()).result.document;
    const expected=payload.replace(JSON.stringify(scopeDiff.before),JSON.stringify(scopeDiff.after));
    expect(Buffer.from(saved.payload,'base64').toString()).toBe(expected);
    expect(saved.sha256).toBe(createHash('sha256').update(expected).digest('hex'));
    await enter(page,pilot);
    await openLibraryProject(page,scopeDiff.after);
    await expect(page.getByTestId('pilot-revision')).toHaveText(receipt.document.revisionId);
  } finally { await cleanup(children); }
});

test('Safe Apply needs both UI decisions and preserves foreign project, sibling and same-page drafts', async ({page,browser})=>{
  const children:Instance[]=[];
  try{
    const pilot=await start(children,safeFlags);
    await enter(page,pilot);
    const first='Первый проект Safe Apply', second='Вторая страница события', independent='Независимый проект';
    await libraryCreate(page,first);
    await libraryCreate(page,independent);
    const other=await browser.newPage();
    await enter(other,pilot);
    await openLibraryProject(other,independent);
    await edit(other,'Ручная правка соседнего проекта');
    const outsidePin=await other.getByTestId('pilot-revision').textContent();
    await openLibraryProject(page,first);
    const nav=page.getByRole('navigation',{name:'Страницы проекта'});
    await nav.getByRole('button',{name:'Добавить страницу'}).click();
    await expect(nav.getByRole('button',{name:second,exact:true})).toHaveAttribute('aria-current','page');
    await edit(page,'Ручная правка соседней страницы');
    const sibling={id:await page.getByTestId('pilot-revision').textContent(),digest:await page.getByTestId('pilot-digest').textContent()};
    await nav.getByRole('button',{name:first,exact:true}).click();
    await page.getByRole('button',{name:'К Workspace'}).click();
    const resumed=openLibrary(page).getByRole('region',{name:'Открытая Studio'});
    await expect(resumed).toContainText('Проект: Тестовая страница события');
    await expect(resumed).toContainText('Страница: '+first);
    await resumed.getByRole('button',{name:'Продолжить в Studio'}).click();
    const writes:string[]=[];
    page.on('request',req=>{if(req.url().endsWith(applyPath)) writes.push(req.postData()??'');});
    const layers=page.getByRole('navigation',{name:'Слои страницы'});
    const inspector=page.getByRole('complementary',{name:'Inspector WebPage'});
    await layers.getByRole('button',{name:'Hero',exact:true}).click();
    await inspector.getByLabel(/^Заголовок/).fill('Ручная правка целевого заголовка');
    let chat=await requestProposal(page);
    await expect(chat.getByRole('alert')).toContainText('ручная правка');
    await expect(chat.getByRole('button',{name:'Принять предложение'})).toBeDisabled();
    await chat.getByRole('button',{name:'Отклонить предложение'}).click();
    await expect(chat.getByRole('status')).toContainText('Предложение отклонено');
    await chat.getByRole('button',{name:'Закрыть'}).click();
    expect(writes).toHaveLength(0);
    await expect(inspector.getByLabel(/^Заголовок/)).toHaveValue('Ручная правка целевого заголовка');
    await inspector.getByLabel(/^Заголовок/).fill(first);
    await inspector.getByLabel(/^Основной текст/).fill('Неприменённый ручной текст Hero');
    chat=await requestProposal(page);
    await chat.getByRole('button',{name:'Принять предложение'}).press('Enter');
    expect(writes).toHaveLength(0);
    const save=chat.getByRole('button',{name:'Применить и сохранить'});
    await expect(save).toBeFocused();
    await save.press('Enter');
    await expect(page.getByTestId('storage-status')).toContainText('Заголовок AI сохранён');
    expect(writes).toHaveLength(1);
    await expect(inspector.getByLabel(/^Заголовок/)).toHaveValue(first+' · программа');
    await expect(inspector.getByLabel(/^Основной текст/)).toHaveValue('Неприменённый ручной текст Hero');
    await nav.getByRole('button',{name:second,exact:true}).click();
    await expect(inspector.getByLabel(/^Заголовок/)).toHaveValue('Ручная правка соседней страницы');
    await expect(page.getByTestId('pilot-revision')).toHaveText(sibling.id!);
    await expect(page.getByTestId('pilot-digest')).toHaveText(sibling.digest!);
    await expect(other.getByRole('complementary',{name:'Inspector WebPage'}).getByLabel(/^Заголовок/)).toHaveValue('Ручная правка соседнего проекта');
    await expect(other.getByTestId('pilot-revision')).toHaveText(outsidePin!);
    await other.close();
  }finally{await cleanup(children);}
});

test('Safe Apply permits only manual retry after queue rejection and reconciles a lost reply while preserving a newer draft', async ({page})=>{
  const children:Instance[]=[];
  try {
    const pilot=await start(children,[...safeFlags,'--test-drop-edit']);
    await enter(page,pilot);
    const name='Заголовок эксперимента';
    await libraryCreate(page,name);
    await openLibraryProject(page,name);
    const status=page.getByTestId('storage-status');
    const writes:string[]=[], checks:string[]=[];
    page.on('request',request=>{
      if(request.url().endsWith(applyPath)) writes.push(request.postData()??'');
      if(request.url().endsWith(receiptPath)) checks.push(request.postData()??'');
    });
    await page.route('**'+applyPath,route=>route.fulfill({status:503,json:{
      scope:'C_WEB_PAGE_WORKSPACE_TEST_ONLY',error:'C_QUEUE',outcome:'NOT_ADMITTED',
    }}),{times:1});
    const chat=await requestProposal(page);
    await chat.getByRole('button',{name:'Принять предложение'}).click();
    await chat.getByRole('button',{name:'Применить и сохранить'}).click();
    await expect(status).toContainText('Очередь занята');
    expect(writes).toHaveLength(1);
    expect(checks).toHaveLength(0);
    await page.getByRole('button',{name:'Повторить сохранение предложения'}).press('Enter');
    await expect(status).toContainText('Исход сохранения неизвестен');
    const inspector=page.getByRole('complementary',{name:'Inspector WebPage'});
    await page.getByRole('navigation',{name:'Слои страницы'}).getByRole('button',{name:'Hero',exact:true}).click();
    await inspector.getByLabel(/^Заголовок/).fill('Новый заголовок после отправки');
    await page.getByText('Повторная авторизация',{exact:true}).click();
    await reauthorize(page,pilot);
    await expect(page.getByText('Сессия обновлена для владельца этой ревизии.')).toBeVisible();
    await page.getByRole('button',{name:'Проверить receipt',exact:true}).press('Enter');
    await expect(status).toContainText('Результат восстановлен по receipt');
    await expect(status).toBeFocused();
    await expect(inspector.getByLabel(/^Заголовок/)).toHaveValue('Новый заголовок после отправки');
    expect(writes).toHaveLength(2);
    expect(checks).toEqual([writes[0]]);
    expect(writes[1]).toBe(writes[0]);
  } finally { await cleanup(children); }
});

test('Safe Apply waits for a new explicit confirmation after a refused session', async ({ page }) => {
  const children: Instance[] = [];
  try {
    const pilot = await start(children, safeFlags);
    await enter(page, pilot);
    const title = 'Заголовок для повторного входа';
    await libraryCreate(page, title);
    await openLibraryProject(page, title);
    const revision = await page.getByTestId('pilot-revision').textContent();
    const writes: Array<string | null> = [];
    page.on('request', request => {
      if (request.url().endsWith(applyPath)) writes.push(request.postData());
    });
    await page.route('**'+applyPath, async route => {
      const revoked = await fetch(pilot.info.url + pilotPath + '/session/logout', {
        method: 'POST', headers: { Origin: pilot.info.url, Authorization: route.request().headers().authorization },
      });
      expect(revoked.status).toBe(200);
      await route.continue();
    }, { times: 1 });
    const chat = await requestProposal(page);
    await chat.getByRole('button', { name: 'Принять предложение' }).click();
    const refused = page.waitForResponse(response => response.url().endsWith(applyPath));
    await chat.getByRole('button', { name: 'Применить и сохранить' }).click();
    const refusal = await refused;
    expect(refusal.status()).toBe(401);
    expect(await refusal.json()).toMatchObject({ error: 'C_SESSION', outcome: 'NOT_ADMITTED' });
    const retry = page.getByRole('button', { name: 'Повторить сохранение предложения' });
    await expect(retry).toBeDisabled();
    await page.getByText('Повторная авторизация', { exact: true }).click();
    await reauthorize(page, pilot);
    await expect(retry).toBeEnabled();
    await expect(page.getByTestId('pilot-revision')).toHaveText(revision!);
    expect(writes).toHaveLength(1);
    await retry.press('Enter');
    await expect(page.getByTestId('storage-status')).toContainText('Заголовок AI сохранён');
    await expect(page.getByTestId('pilot-revision')).not.toHaveText(revision!);
    expect(writes).toEqual([writes[0], writes[0]]);
  } finally { await cleanup(children); }
});

test('Safe Apply offers no overwrite when the project changes after proposal',async ({page,browser})=>{
  const children:Instance[]=[];
  try {
    const pilot=await start(children,safeFlags);
    await enter(page,pilot);
    const name='Проект с конфликтом';
    await libraryCreate(page,name);
    await openLibraryProject(page,name);
    const second=await browser.newPage();
    await enter(second,pilot);
    await openLibraryProject(second,name);
    const chat=await requestProposal(page);
    await chat.getByRole('button',{name:'Принять предложение'}).click();
    await edit(second,'Сохранено в другой вкладке');
    await second.getByRole('button',{name:'Сохранить',exact:true}).click();
    await expect(second.getByTestId('storage-status')).toHaveText('Сохранено');
    const blocked=page.waitForResponse(response=>response.url().endsWith(applyPath));
    await chat.getByRole('button',{name:'Применить и сохранить'}).click();
    expect((await blocked).status()).toBe(409);
    await expect(page.getByTestId('storage-status')).toHaveText('Конфликт ревизий');
    await expect(page.getByRole('button',{name:'Проверить receipt'})).toHaveCount(0);
    await second.close();
  }finally{await cleanup(children);}
});

test('Workspace creates, searches and reopens a live project while keeping drafts, AI and revision pins', async ({ page,browser },info) => {
  const children:Instance[]=[];
  try {
    const first=await start(children,libraryFlags);
    await page.setViewportSize({width:1440,height:940});
    await enter(page,first);
    const workspace=openLibrary(page);
    await libraryCreate(page,'Проект контрольной мастерской');
    await libraryCreate(page,'Другой рабочий проект');
    await evidence(page,info,'workspace-real-desktop');
    await workspace.getByRole('button',{name:'Открыть проект Проект контрольной мастерской',exact:true}).click();
    await edit(page,'Подтверждённая мастерская');
    await page.getByRole('button',{name:'Сохранить',exact:true}).click();
    await expect(page.getByTestId('storage-status')).toHaveText('Сохранено');
    const firstPin=await page.getByTestId('pilot-revision').textContent();
    const inspector=page.getByRole('complementary',{name:'Inspector WebPage'});
    await inspector.getByLabel(/^Заголовок/).fill('Черновик после сохранения');
    await page.getByRole('button',{name:'К Workspace'}).press('Enter');
    await expect(workspace.getByRole('heading',{name:'Мои проекты',exact:true})).toBeFocused();
    await expect(workspace.getByRole('region',{name:'Открытая Studio'})).toContainText('правки и незавершённые действия остаются');
    await page.keyboard.press('/');
    const query=workspace.getByRole('searchbox');
    await expect(query).toBeFocused();
    await query.fill('Другой');
    await workspace.getByRole('button',{name:'Открыть проект Другой рабочий проект',exact:true}).click();
    const protection=page.getByRole('dialog',{name:'Переключить проект?'});
    await expect(protection).toBeVisible();
    await protection.getByRole('button',{name:'Остаться в Workspace',exact:true}).press('Enter');
    await expect(protection).toHaveCount(0);
    await expect(workspace.getByRole('button',{name:'Открыть проект Другой рабочий проект',exact:true})).toBeFocused();
    await expect(query).toHaveValue('Другой');
    await query.fill('подтверждённая');
    await expect(workspace.getByRole('article')).toHaveCount(1);
    await workspace.getByRole('button',{name:'Список',exact:true}).press('Enter');
    await expect(workspace.getByRole('button',{name:'Список',exact:true})).toHaveAttribute('aria-pressed','true');
    await workspace.getByRole('button',{name:'Продолжить проект Подтверждённая мастерская',exact:true}).click();
    await expect(inspector.getByLabel(/^Заголовок/)).toHaveValue('Черновик после сохранения');
    await expect(page.getByTestId('pilot-revision')).toHaveText(firstPin!);
    const ai=page.getByRole('button',{name:'AI Chat',exact:true});
    await ai.click();
    const chat=page.getByRole('dialog',{name:'AI Chat'});
    await chat.getByRole('button',{name:'Использовать пример'}).click();
    const submit=chat.getByRole('button',{name:'Получить предложение'});
    await submit.press('Enter');
    await expect(chat.getByRole('region',{name:'Предложение'})).toContainText('Подтверждённая мастерская · программа');
    await expect(submit).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(inspector.getByLabel(/^Заголовок/)).toHaveValue('Черновик после сохранения');
    await inspector.getByRole('button',{name:'Применить',exact:true}).click();
    const write=page.waitForResponse(r=>r.url().endsWith('/commands/save-web-page-v1')&&r.ok());
    await page.getByRole('button',{name:'Сохранить',exact:true}).click();
    const { receipt }=(await (await write).json()).result;
    await expect(page.getByTestId('storage-status')).toHaveText('Сохранено');
    await page.getByRole('button',{name:'К Workspace'}).click();
    await expect(query).toHaveValue('подтверждённая');
    await expect(workspace.getByRole('button',{name:'Список',exact:true})).toHaveAttribute('aria-pressed','true');
    await page.close();
    await first.close();

    const resumed=await start(children,[...libraryFlags,'--resume',first.info.state]);
    const next=await browser.newPage();
    await enter(next,resumed);
    const library=openLibrary(next);
    await library.getByRole('searchbox').fill('Черновик после сохранения');
    await library.getByRole('button',{name:'Открыть проект Черновик после сохранения',exact:true}).click();
    await expect(next.getByTestId('pilot-revision')).toHaveText(receipt.document.revisionId);
    await expect(next.getByTestId('pilot-digest')).toHaveText(receipt.document.sha256);
    await expect(next.getByRole('region',{name:'Canvas WebPage'})).toContainText('Черновик после сохранения');
    await next.close();
  } finally { await cleanup(children); }
});

test('Workspace owner isolation and CAS hold across library navigation', async ({ page,browser }) => {
  const children:Instance[]=[];
  try {
    const server=await start(children,libraryFlags);
    await enter(page,server);
    const library=openLibrary(page);
    await libraryCreate(page,'Приватная мастерская');
    const firstProject=library.getByRole('button',{name:'Открыть проект Приватная мастерская'});
    await firstProject.click();
    await edit(page,'Мой конфликтующий черновик');
    await page.getByRole('button',{name:'К Workspace'}).click();
    const foreign=await browser.newPage();
    await enter(foreign,server,'foreignCode');
    await expect(openLibrary(foreign)).toContainText('У вас пока нет проектов.');
    await expect(openLibrary(foreign)).not.toContainText('Приватная мастерская');
    await foreign.close();

    const second=await browser.newPage();
    await enter(second,server);
    await openLibrary(second).getByRole('button',{name:'Открыть проект Приватная мастерская'}).click();
    await edit(second,'Подтверждено другой вкладкой');
    await second.getByRole('button',{name:'Сохранить',exact:true}).click();
    await expect(second.getByTestId('storage-status')).toHaveText('Сохранено');
    await library.getByRole('button',{name:'Продолжить в Studio',exact:true}).click();
    await page.getByRole('button',{name:'Сохранить',exact:true}).click();
    await expect(page.getByTestId('storage-status')).toContainText('Конфликт ревизий');
    await page.getByRole('button',{name:'К Workspace'}).click();
    await library.getByRole('button',{name:'Закрыть проект в Studio',exact:true}).click();
    const guard=page.getByRole('dialog',{name:'Закрыть проект в Studio?'});
    await expect(guard.getByRole('textbox',{name:'Правки для ручного копирования'})).toHaveValue(/Мой конфликтующий черновик/);
    await page.keyboard.press('Escape');
    await library.getByRole('button',{name:'Продолжить в Studio',exact:true}).click();
    await expect(page.getByRole('region',{name:'Canvas WebPage'})).toContainText('Мой конфликтующий черновик');
    await expect(page.getByRole('button',{name:'Сохранить',exact:true})).toBeDisabled();
    await second.close();
  } finally { await cleanup(children); }
});

test('Workspace reports bounded owner results and adapts to three themes at all widths', async ({ page },info) => {
  const children:Instance[]=[];
  try {
    const server=await start(children,libraryFlags);
    await enter(page,server);
    const library=openLibrary(page);
    await libraryCreate(page,'Проект из ограниченной выдачи');
    await page.route('**/commands/list-web-page-documents-v1',async route=>{
      const upstream=await route.fetch();
      const data=await upstream.json();
      if(data.result?.kind==='web-page-list') data.result.truncated=true;
      await route.fulfill({response:upstream,json:data});
    });
    await library.getByRole('button',{name:'Обновить список'}).click();
    await expect(library).toContainText('Доступна часть списка.');
    await expect(library.getByRole('article')).not.toContainText('1 страница');
    await library.getByRole('searchbox').fill('Другой');
    await expect(library).toContainText('По этому запросу проектов в выдаче нет.');
    await library.getByRole('searchbox').clear();
    for (const width of [1440,768,390,320]) {
      await page.setViewportSize({width,height:900});
      const theme=page.getByLabel('Тема оболочки');
      for (const mode of ['light','dark','system']) {
        await theme.selectOption(mode);
        if(mode==='system') await page.emulateMedia({colorScheme:'light',reducedMotion:'reduce'});
        await expect(page.locator('.zs-platform')).toHaveAttribute('data-zarya-scheme',mode==='system'?'light':mode);
        await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        if (mode==='dark'&&width!==320) await evidence(page,info,'workspace-real-'+width);
      }
    }
  } finally { await cleanup(children); }
});

test('Workspace retains the original receipt and newer draft after a lost save response', async ({ page }) => {
  const children:Instance[]=[];
  try {
    const server=await start(children,[...libraryFlags,'--test-drop-edit']);
    await enter(page,server);
    await libraryCreate(page,'Сверка в Workspace');
    await openLibrary(page).getByRole('button',{name:'Открыть проект Сверка в Workspace'}).click();
    await edit(page,'Первая отправленная правка');
    let submitted:string|null=null;
    let writes=0;
    page.on('request',request=>{
      if(request.url().endsWith('/commands/save-web-page-v1')){ writes++; submitted=request.postData(); }
    });
    await page.getByRole('button',{name:'Сохранить',exact:true}).click();
    await expect(page.getByTestId('storage-status')).toContainText('Исход сохранения неизвестен');
    const inspector=page.getByRole('complementary',{name:'Inspector WebPage'});
    await inspector.getByLabel(/^Заголовок/).fill('Более новый ввод после отправки');
    await page.getByRole('button',{name:'К Workspace'}).click();
    const library=openLibrary(page);
    const statusRequest=page.waitForRequest(req=>req.url().endsWith('/status/save-web-page-v1'));
    const statusReply=page.waitForResponse(reply=>reply.url().endsWith('/status/save-web-page-v1')&&reply.ok());
    await library.getByRole('button',{name:'Проверить receipt'}).click();
    expect((await statusRequest).postData()).toBe(submitted);
    const { result:{ receipt } }=(await (await statusReply).json());
    await expect(library).toContainText('предыдущая ревизия подтверждена');
    await library.getByRole('button',{name:'Продолжить в Studio',exact:true}).click();
    await expect(inspector.getByLabel(/^Заголовок/)).toHaveValue('Более новый ввод после отправки');
    await expect(page.getByTestId('pilot-revision')).toHaveText(receipt.document.revisionId);
    await expect(page.getByRole('button',{name:'Сохранить',exact:true})).toBeDisabled();
    expect(writes).toBe(1);
  } finally { await cleanup(children); }
});

const adoptionFlags=['--unified-workspace','--fake-ai'] as const;
const libraryMain=(page:Page)=>page.locator('.lib-frame:not([hidden])');
const visibleStudio=(page:Page)=>page.locator('[data-library-session]:not([hidden])');
const openAdopted=(page:Page,title:string)=>libraryMain(page).getByRole('button',{name:'Открыть проект '+title,exact:true});
async function createAdopted(page:Page,title:string) {
  await libraryMain(page).getByRole('button',{name:'Создать проект',exact:true}).first().click();
  const dialog=page.getByRole('dialog',{name:'Создать проект'});
  await dialog.getByLabel('Заголовок первой страницы').fill(title);
  await dialog.getByRole('button',{name:'Создать сайт'}).click();
  await expect(openAdopted(page,title)).toBeVisible();
}

for (const desktopWidth of [801, 1024]) test(`Protected Workspace rail hands keyboard focus to the menu at ${desktopWidth} → 800`, async ({ page }) => {
  const children: Instance[] = [];
  try {
    await page.setViewportSize({ width: desktopWidth, height: 900 });
    const server = await start(children, adoptionFlags);
    await enter(page, server);
    const lib = libraryMain(page);
    const rail = lib.getByRole('complementary', { name: 'Разделы Workspace' });
    const all = rail.getByRole('button', { name: 'Все проекты', exact: true });
    await all.focus();
    const commands: string[] = [];
    page.on('request', request => {
      if (request.url().includes('/commands/') && !request.url().includes('/commands/read-')) commands.push(request.url());
    });
    await page.setViewportSize({ width: 800, height: 900 });
    await expect(rail).toHaveCount(0);
    const menu = lib.getByRole('button', { name: 'Открыть навигацию' });
    await expect(menu).toBeFocused();
    await expect(menu).toHaveCSS('outline-style', 'solid');
    await page.keyboard.press('Tab');
    await expect(lib.getByRole('combobox', { name: 'Тема оболочки' })).toBeFocused();
    await menu.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Навигация', exact: true });
    const close = dialog.getByRole('button', { name: 'Закрыть: Навигация' });
    await expect(close).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(close).not.toBeFocused();
    expect(await dialog.evaluate(el => el.contains(document.activeElement))).toBe(true);
    await page.keyboard.press('Tab');
    await expect(close).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(menu).toBeFocused();
    await menu.press('Enter');
    await dialog.getByRole('button', { name: 'Все проекты', exact: true }).press('Enter');
    await expect(lib.getByRole('heading', { name: 'Все проекты', level: 1 })).toBeFocused();
    const search = lib.getByRole('searchbox', { name: 'Поиск проектов' });
    await search.fill('Локальный фильтр');
    await expect(search).toBeFocused();
    for (const width of [desktopWidth, 800, desktopWidth]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(rail).toHaveCount(width > 800 ? 1 : 0);
      await expect(search).toBeFocused();
      await expect(search).toHaveValue('Локальный фильтр');
    }
    expect(commands).toEqual([]);
  } finally { await cleanup(children); }
});

test('Protected Studio restores focus from closed mobile Layers to the editor on desktop', async ({ page }) => {
  const children: Instance[] = [];
  try {
    const server = await start(children, adoptionFlags);
    await enter(page, server);
    const title = 'Проект проверки фокуса';
    await createAdopted(page, title);
    await openAdopted(page, title).press('Enter');
    const view = visibleStudio(page);
    const heading = view.getByRole('heading', { name: title, level: 1 });
    const layers = view.getByRole('button', { name: 'Слои', exact: true });
    const panel = view.getByRole('dialog', { name: 'Слои' });
    await expect(heading).toBeVisible();
    const revision = await view.getByTestId('pilot-revision').textContent();
    const digest = await view.getByTestId('pilot-digest').textContent();
    await view.getByText('Подтверждённая ревизия', { exact: true }).click();
    const locator = view.getByLabel('Ссылка на ревизию');
    const original = await locator.inputValue();
    const commands: string[] = [];
    page.on('request', request => {
      if (request.url().includes('/commands/') && !request.url().includes('/commands/read-')) commands.push(request.url());
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await layers.focus();
    await expect(panel).not.toBeVisible();
    await page.setViewportSize({ width: 1024, height: 900 });
    await expect(layers).toHaveCount(0);
    await expect(heading).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(view.getByRole('button', { name: 'Desktop', exact: true })).toBeFocused();
    await page.setViewportSize({ width: 390, height: 844 });
    await layers.press('Enter');
    await expect(panel.getByRole('button', { name: 'На холст' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(layers).toBeFocused();
    await layers.press('Enter');
    await page.setViewportSize({ width: 1024, height: 900 });
    await expect(panel).not.toBeVisible();
    await expect(heading).toBeFocused();
    await expect(view.getByTestId('pilot-revision')).toHaveText(revision!);
    await expect(view.getByTestId('pilot-digest')).toHaveText(digest!);
    await expect(locator).toHaveValue(original);
    expect(commands).toEqual([]);
  } finally { await cleanup(children); }
});

test('Protected Studio restores the open Layers dialog to its own heading with two Studios mounted', async ({ page }, info) => {
  const children: Instance[] = [];
  try {
    const server = await start(children, [...adoptionFlags, '--safe-apply', '--ai-budget-fake']);
    await enter(page, server);
    const first = 'Студия A — фокус';
    const second = 'Студия B — фокус';
    await createAdopted(page, first);
    await createAdopted(page, second);
    await openAdopted(page, first).press('Enter');
    const view = visibleStudio(page);
    await expect(view.getByRole('heading', { name: first, level: 1 })).toBeVisible();
    await view.getByRole('button', { name: 'К Workspace' }).press('Enter');
    const openSecond = openAdopted(page, second);
    await expect(openSecond).toBeEnabled();
    await openSecond.press('Enter');
    const heading = view.getByRole('heading', { name: second, level: 1 });
    await expect(heading).toBeVisible();
    await view.getByText('Подтверждённая ревизия', { exact: true }).click();
    const locator = view.getByLabel('Ссылка на ревизию');
    const pin = await locator.inputValue();
    const revision = await view.getByTestId('pilot-revision').textContent();
    const digest = await view.getByTestId('pilot-digest').textContent();
    let writes = 0;
    let proposals = 0;
    page.on('request', request => {
      if (/\/commands\/(apply|create|add|save)-/.test(request.url())) writes++;
      if (request.url().endsWith(HEADING_PROPOSAL_ROUTE)) proposals++;
    });
    await expect(page.locator('[data-library-session]')).toHaveCount(2);
    await expect(page.locator('[data-library-session][hidden][inert] .ze-identity h1')).toHaveText(first);
    const layers = view.getByRole('button', { name: 'Слои', exact: true });
    const inspector = view.getByRole('button', { name: 'Inspector', exact: true });
    const dialog = view.getByRole('dialog', { name: 'Слои' });
    for (const [mobile, desktop] of [[390, 1024], [800, 801], [799, 1024]]) {
      await page.setViewportSize({ width: mobile, height: 900 });
      await layers.press('Enter');
      await expect(dialog.getByRole('button', { name: 'На холст' })).toBeFocused();
      await page.setViewportSize({ width: desktop, height: 900 });
      await expect(dialog).not.toBeVisible();
      await expect(heading, `Active after resize: ${await page.evaluate(() => document.activeElement?.tagName)}`).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(view.getByRole('button', { name: 'Desktop', exact: true })).toBeFocused();
    }
    await page.setViewportSize({ width: 768, height: 900 });
    await layers.press('Enter');
    await dialog.getByRole('button', { name: 'Hero', exact: true }).press('Enter');
    const replacement = view.getByRole('dialog', { name: 'Inspector' });
    await expect(replacement.getByRole('button', { name: 'На холст' })).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    expect(await replacement.evaluate(el => el.contains(document.activeElement))).toBe(true);
    await page.keyboard.press('Tab');
    await expect(replacement.getByRole('button', { name: 'На холст' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(inspector).toBeFocused();
    await inspector.press('Enter');
    await page.setViewportSize({ width: 1024, height: 900 });
    await expect(replacement).not.toBeVisible();
    await expect(heading).toBeFocused();
    const ai = view.getByRole('button', { name: 'AI Chat', exact: true });
    await ai.press('Enter');
    const chat = view.getByRole('dialog', { name: 'AI Chat' });
    await expect(chat).toContainText('Резерв доступен');
    const prompt = chat.getByRole('textbox');
    await prompt.fill('Локальный ввод без отправки');
    for (const width of [320, 390, 801, 1024]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(prompt).toBeFocused();
      await expect(prompt).toHaveValue('Локальный ввод без отправки');
    }
    await page.keyboard.press('Escape');
    await expect(ai).toBeFocused();
    await expect(locator).toHaveValue(pin);
    await expect(view.getByTestId('pilot-revision')).toHaveText(revision!);
    await expect(view.getByTestId('pilot-digest')).toHaveText(digest!);
    expect(proposals).toBe(0);
    expect(writes).toBe(0);
    await budgetCounters(server.info.state, writes, info, 0);
  } finally { await cleanup(children); }
});

test('Protected Studio transfers desktop Layers and Inspector focus to their mobile controls', async ({ page }) => {
  const children: Instance[] = [];
  try {
    await page.setViewportSize({ width: 1024, height: 900 });
    const server = await start(children, adoptionFlags);
    await enter(page, server);
    const title = 'Панели Studio — фокус';
    await createAdopted(page, title);
    await openAdopted(page, title).press('Enter');
    const view = visibleStudio(page);
    const tree = view.getByRole('navigation', { name: 'Слои страницы' });
    const hero = tree.getByRole('button', { name: 'Hero', exact: true });
    const layers = view.getByRole('button', { name: 'Слои', exact: true });
    const inspector = view.getByRole('button', { name: 'Inspector', exact: true });
    const zoom = view.getByRole('combobox', { name: 'Масштаб' });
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
    const field = view.getByRole('complementary', { name: 'Inspector WebPage' }).getByLabel(/^Заголовок/);
    await field.fill('Черновик защищённого пилота');
    await page.setViewportSize({ width: 800, height: 900 });
    await expect(inspector).toBeFocused();
    await inspector.press('Enter');
    await expect(view.getByRole('dialog', { name: 'Inspector' }).getByLabel(/^Заголовок/)).toHaveValue('Черновик защищённого пилота');
    await page.keyboard.press('Escape');
    await expect(inspector).toBeFocused();
  } finally { await cleanup(children); }
});

test('Unified Workspace adopts real project cards and preserves independent Hero and section drafts', async ({page,browser},info)=>{
  const children:Instance[]=[];
  try {
    const server=await start(children,adoptionFlags);
    await enter(page,server);
    await expect(libraryMain(page).getByRole('heading',{name:'С чего начнём?'})).toBeVisible();
    await createAdopted(page,'Атлас мастерских');
    await createAdopted(page,'Библиотека лекций');
    const lib=libraryMain(page);
    await expect(lib.locator('.lib-mini')).toHaveCount(2);
    const rename=lib.getByRole('button',{name:'Действия проекта Атлас мастерских'});
    await rename.click();
    await lib.getByRole('button',{name:'Назвать в библиотеке'}).click();
    const dialog=page.getByRole('dialog',{name:'Название в библиотеке'});
    await expect(dialog).toContainText('в этой вкладке');
    await dialog.getByLabel('Название проекта').fill('Мой локальный Атлас');
    await dialog.getByRole('button',{name:'Применить название'}).click();
    const a=openAdopted(page,'Мой локальный Атлас');
    await a.click();
    const view=visibleStudio(page);
    const inspector=view.getByRole('complementary',{name:'Inspector WebPage'});
    await expect(view.getByRole('heading',{level:1,name:'Атлас мастерских'})).toBeVisible();
    await edit(page,'Применённый Атлас');
    await inspector.getByLabel(/^Заголовок/).fill('Неприменённый Атлас');
    await view.getByRole('button',{name:'К Workspace'}).click();
    await openAdopted(page,'Библиотека лекций').click();
    await view.getByRole('button',{name:'Добавить секцию «Текст»'}).click();
    await inspector.getByLabel(/^Заголовок секции/).fill('Секция лекций');
    await inspector.getByRole('button',{name:'Применить',exact:true}).click();
    await inspector.getByLabel(/^Текст секции/).fill('Неприменённый текст лекций');
    await view.getByRole('button',{name:'К Workspace'}).click();
    await lib.getByLabel('Состояние проекта').selectOption('draft');
    await expect(lib.locator('.lib-card')).toHaveCount(2);
    await lib.getByLabel('Сортировка').selectOption('pages');
    await lib.getByRole('button',{name:'Список',exact:true}).click();
    await expect(lib.locator('.lib-projects')).toHaveClass(/list/);
    await lib.getByRole('searchbox').fill('атлас');
    await expect(lib.locator('.lib-card')).toHaveCount(1);
    await a.click();
    await expect(inspector.getByLabel(/^Заголовок/)).toHaveValue('Неприменённый Атлас');
    await expect(view.getByRole('region',{name:'Canvas WebPage'})).toContainText('Применённый Атлас');
    await inspector.getByRole('button',{name:'Применить',exact:true}).click();
    const writeA=page.waitForResponse(r=>r.url().endsWith('/commands/save-web-page-v1')&&r.ok());
    await view.getByRole('button',{name:'Сохранить',exact:true}).click();
    const {receipt:A}=(await (await writeA).json()).result;
    await expect(view.getByTestId('pilot-revision')).toHaveText(A.document.revisionId);
    await view.getByRole('button',{name:'К Workspace'}).click();
    await lib.getByRole('searchbox').clear();
    await expect(lib.locator('.lib-card')).toHaveCount(1);
    await openAdopted(page,'Библиотека лекций').click();
    await expect(inspector.getByLabel(/^Текст секции/)).toHaveValue('Неприменённый текст лекций');
    await inspector.getByRole('button',{name:'Применить',exact:true}).click();
    const writeB=page.waitForResponse(r=>r.url().endsWith('/commands/save-web-page-v2')&&r.ok());
    await view.getByRole('button',{name:'Сохранить',exact:true}).click();
    const {receipt:B}=(await (await writeB).json()).result;
    await expect(view.getByTestId('pilot-digest')).toHaveText(B.document.sha256);
    expect(B.projectId).not.toBe(A.projectId);
    await view.getByRole('button',{name:'AI Chat',exact:true}).click();
    const chat=page.getByRole('dialog',{name:'AI Chat'});
    await chat.getByRole('button',{name:'Использовать пример'}).click();
    await chat.getByRole('button',{name:'Получить предложение'}).click();
    await expect(chat.getByRole('region',{name:'Предложение'})).toContainText('Библиотека лекций · программа');
    await page.keyboard.press('Escape');
    await view.getByRole('button',{name:'К Workspace'}).click();
    await lib.getByLabel('Состояние проекта').selectOption('all');
    await evidence(page,info,'unified-owner-library');
    await page.close();
    await server.close();
    const restarted=await start(children,[...adoptionFlags,'--resume',server.info.state]);
    const fresh=await browser.newPage();
    await enter(fresh,restarted);
    await openAdopted(fresh,'Неприменённый Атлас').click();
    await expect(visibleStudio(fresh).getByTestId('pilot-revision')).toHaveText(A.document.revisionId);
    await expect(visibleStudio(fresh).getByTestId('pilot-digest')).toHaveText(A.document.sha256);
    await visibleStudio(fresh).getByRole('button',{name:'К Workspace'}).click();
    await openAdopted(fresh,'Библиотека лекций').click();
    await expect(visibleStudio(fresh).getByTestId('pilot-revision')).toHaveText(B.document.revisionId);
    await expect(visibleStudio(fresh).getByTestId('pilot-digest')).toHaveText(B.document.sha256);
    await expect(visibleStudio(fresh).getByRole('region',{name:'Canvas WebPage'})).toContainText('Неприменённый текст лекций');
    await fresh.close();
  } finally { await cleanup(children); }
});

test('Unified Workspace shares the updated DEV lease and preserves a paused receipt across projects',async({page,browser})=>{
  const children:Instance[]=[];
  try{
    const server=await start(children,[...adoptionFlags,'--test-drop-edit']);
    await enter(page,server);
    await createAdopted(page,'Архив событий');
    await createAdopted(page,'Билетная мастерская');
    const foreign=await browser.newPage();
    await enter(foreign,server,'foreignCode');
    await expect(libraryMain(foreign)).toContainText('Пока нет проектов');
    await expect(libraryMain(foreign)).not.toContainText('Архив событий');
    await foreign.close();
    await openAdopted(page,'Архив событий').click();
    const view=visibleStudio(page);
    await edit(page,'Отправленная версия');
    let firstBytes:string|null=null;
    let writes=0;
    page.on('request',request=>{
      if(request.url().endsWith('/commands/save-web-page-v1')){writes++;firstBytes=request.postData()}
    });
    await view.getByRole('button',{name:'Сохранить',exact:true}).click();
    await expect(view.getByTestId('storage-status')).toContainText('Исход сохранения неизвестен');
    await view.getByRole('complementary',{name:'Inspector WebPage'}).getByLabel(/^Заголовок/).fill('Ввод поверх неизвестного исхода');
    await view.getByRole('button',{name:'К Workspace'}).click();
    await openAdopted(page,'Билетная мастерская').click();
    await view.getByText('Повторная авторизация',{exact:true}).click();
    await reauthorize(page,server);
    await expect(view).toContainText('Сессия обновлена для владельца этой ревизии.');
    await view.getByRole('button',{name:'К Workspace'}).click();
    await openAdopted(page,'Отправленная версия').click();
    const receiptRequest=page.waitForRequest(request=>request.url().endsWith('/status/save-web-page-v1'));
    await view.getByRole('button',{name:'Проверить receipt'}).click();
    expect((await receiptRequest).postData()).toBe(firstBytes);
    await expect(view.getByTestId('storage-status')).toContainText('предыдущая ревизия подтверждена');
    await expect(view.getByRole('complementary',{name:'Inspector WebPage'}).getByLabel(/^Заголовок/)).toHaveValue('Ввод поверх неизвестного исхода');
    expect(writes).toBe(1);
  } finally{await cleanup(children);}
});

test('Unified Workspace Safe Apply saves project B while keeping project A available beyond the list limit', async ({page,browser})=>{
  const children:Instance[]=[];
  const flags=[...adoptionFlags,'--safe-apply'] as const;
  const manual='Проект A: Атлас', target='Проект B: Лаборатория';
  const heading=target+' · программа';
  try {
    const server=await start(children,[...flags,'--test-drop-edit']);
    await enter(page,server);
    await createAdopted(page,manual);
    await createAdopted(page,target);
    const lib=libraryMain(page);
    const view=visibleStudio(page);
    const inspector=view.getByRole('complementary',{name:'Inspector WebPage'});
    const storage=view.getByTestId('storage-status');
    const back=()=>view.getByRole('button',{name:'К Workspace'}).click();
    const resume=(name:string)=>lib.getByRole('region',{name:'Открытые Studio'})
      .getByRole('button',{name:'Продолжить проект '+name,exact:true}).press('Enter');
    const activeLocator=async()=>{
      await view.getByText('Подтверждённая ревизия',{exact:true}).click();
      return view.getByLabel('Ссылка на ревизию').inputValue();
    };
    await openAdopted(page,manual).click();
    await expect(view.getByTestId('pilot-revision')).not.toBeEmpty();
    const originalA={revision:await view.getByTestId('pilot-revision').textContent(),
      digest:await view.getByTestId('pilot-digest').textContent(),locator:await activeLocator()};
    await view.getByRole('button',{name:'Добавить секцию «Текст»'}).click();
    await inspector.getByLabel(/^Заголовок секции/).fill('Применённый заголовок секции A');
    await inspector.getByRole('button',{name:'Применить',exact:true}).click();
    await inspector.getByLabel(/^Текст секции/).fill('Неприменённый текст секции A');
    await back();
    await openAdopted(page,target).click();
    const locatorB=JSON.parse(await activeLocator());
    const originalB=await view.getByTestId('pilot-revision').textContent();
    const owner=await apiLogin(server);
    async function readPayload(locator: typeof locatorB) {
      const response=await apiCommand(server,pilotPath+'/commands/read-web-page-v1',WEB_PAGE_COMMAND_VERSION,owner,{
        dtoVersion:WEB_PAGE_COMMAND_VERSION,projectId:locator.revision.projectId,...locator,
      });
      expect(response.status).toBe(200);
      return Buffer.from((await response.json()).result.document.payload,'base64').toString('utf8');
    }
    const before=await readPayload(locatorB);
    await view.getByRole('navigation',{name:'Слои страницы'}).getByRole('button',{name:'Hero',exact:true}).click();
    await inspector.getByLabel(/^Основной текст/).fill('Независимый черновик основного текста B');
    let writes=0;
    page.on('request',request=>{if(request.url().endsWith(applyPath))writes++});
    const chat=await requestProposal(page);
    await chat.getByRole('button',{name:'Принять предложение'}).press('Enter');
    expect(writes).toBe(0);
    const originalWrite=page.waitForRequest(request=>request.url().endsWith(applyPath));
    await chat.getByRole('button',{name:'Применить и сохранить'}).press('Enter');
    const bytes=(await originalWrite).postData();
    await expect(storage).toContainText('Исход сохранения неизвестен');
    await expect(storage).toBeFocused();
    await view.getByRole('navigation',{name:'Слои страницы'}).getByRole('button',{name:'Hero',exact:true}).click();
    await inspector.getByLabel(/^Заголовок/).fill('Более свежий заголовок B');
    await back();
    await resume(manual);
    await expect(inspector.getByLabel(/^Заголовок секции/)).toHaveValue('Применённый заголовок секции A');
    await expect(inspector.getByLabel(/^Текст секции/)).toHaveValue('Неприменённый текст секции A');
    await view.getByText('Повторная авторизация',{exact:true}).click();
    await reauthorize(page,server);
    await expect(view).toContainText('Сессия обновлена для владельца этой ревизии.');
    await back();
    await resume(target);
    await expect(view.getByRole('heading',{level:1})).toBeFocused();
    const recovery=page.waitForResponse(response=>response.url().endsWith(receiptPath)&&response.ok());
    await view.getByRole('button',{name:'Проверить receipt'}).press('Enter');
    const response=await recovery;
    expect(response.request().postData()).toBe(bytes);
    const {receipt}=(await response.json()).result;
    await expect(storage).toContainText('Результат восстановлен по receipt');
    await expect(storage).toBeFocused();
    await expect(inspector.getByLabel(/^Заголовок/)).toHaveValue('Более свежий заголовок B');
    await expect(inspector.getByLabel(/^Основной текст/)).toHaveValue('Независимый черновик основного текста B');
    expect(receipt.parentRevisionId).toBe(locatorB.revision.id);
    expect(receipt.document.revisionId).not.toBe(originalB);
    await expect(view.getByTestId('pilot-revision')).toHaveText(receipt.document.revisionId);
    expect(await readPayload({...locatorB,revision:receipt.revision}))
      .toBe(before.replace(JSON.stringify(target),JSON.stringify(heading)));
    expect(writes).toBe(1);
    expect(bytes).not.toBeNull();
    const replay=await apiCommand(server,applyPath,HEADING_APPLY_PROFILE,owner,JSON.parse(bytes!));
    expect(replay.status).toBe(200);
    expect((await replay.json()).result.receipt).toEqual({...receipt,replayed:true});

    for (const pageCount of [8,8,8,7]) {
      const created=await apiCommand(server,pilotPath+'/commands/create-web-page-project-v1',WEB_PAGE_WORKSPACE_COMMAND_VERSION,owner,{
        dtoVersion:WEB_PAGE_WORKSPACE_COMMAND_VERSION,idempotencyKey:crypto.randomUUID(),payload:before,
      });
      expect(created.status).toBe(200);
      let revision=(await created.json()).result.receipt.revision;
      for (let count=1; count<pageCount; count++) {
        const added=await apiCommand(server,pilotPath+'/commands/add-web-page-document-v1',WEB_PAGE_COMMAND_VERSION,owner,{
          dtoVersion:WEB_PAGE_COMMAND_VERSION,projectId:revision.projectId,expectedRevision:revision,
          documentId:null,payload:before,idempotencyKey:crypto.randomUUID(),
        });
        expect(added.status).toBe(200);
        revision=(await added.json()).result.receipt.revision;
      }
    }
    const listed=page.waitForResponse(reply=>reply.ok()&&reply.url().endsWith('/commands/list-web-page-documents-v1'));
    await back();
    const {documents,truncated}=(await (await listed).json()).result;
    const aId=JSON.parse(originalA.locator).revision.projectId;
    expect(truncated).toBe(true);
    expect(documents).toHaveLength(32);
    expect(documents.some((doc:{revision:{projectId:string}})=>doc.revision.projectId===aId)).toBe(false);
    await expect(lib).toContainText('Показана часть документов');
    await lib.getByRole('searchbox').fill('Исключить все карточки');
    await expect(lib.locator('.lib-card')).toHaveCount(0);
    await resume(manual);
    await expect(inspector.getByLabel(/^Текст секции/)).toHaveValue('Неприменённый текст секции A');
    await expect(view.getByTestId('pilot-revision')).toHaveText(originalA.revision!);
    await expect(view.getByTestId('pilot-digest')).toHaveText(originalA.digest!);
    await server.close();
    const restarted=await start(children,[...flags,'--resume',server.info.state]);
    const fresh=await browser.newPage();
    await enter(fresh,restarted);
    const freshLib=libraryMain(fresh);
    await freshLib.getByRole('navigation',{name:'Рабочее пространство'}).getByRole('button',{name:'Все проекты',exact:true}).click();
    await openAdopted(fresh,heading).click();
    await expect(visibleStudio(fresh).getByTestId('pilot-revision')).toHaveText(receipt.document.revisionId);
    await expect(visibleStudio(fresh).getByTestId('pilot-digest')).toHaveText(receipt.document.sha256);
    await visibleStudio(fresh).getByRole('button',{name:'К Workspace'}).click();
    await freshLib.getByText('Открыть историческую ревизию',{exact:true}).click();
    await freshLib.getByLabel('Ссылка на ревизию').fill(originalA.locator);
    await freshLib.getByRole('button',{name:'Открыть ревизию',exact:true}).click();
    await expect(visibleStudio(fresh).getByTestId('pilot-revision')).toHaveText(originalA.revision!);
    await expect(visibleStudio(fresh).getByTestId('pilot-digest')).toHaveText(originalA.digest!);
    await fresh.close();
  } finally { await cleanup(children); }
});

test('Unified Workspace retains Site Manifest and Site Shell on a live project',async({page})=>{
  const children:Instance[]=[];
  try{
    const server=await start(children,adoptionFlags);
    await enter(page,server);
    await createAdopted(page,'Сайт круглого стола');
    await openAdopted(page,'Сайт круглого стола').click();
    const view=visibleStudio(page);
    const nav=view.getByRole('navigation',{name:'Страницы проекта'});
    await nav.getByRole('button',{name:'Добавить страницу'}).click();
    await expect(nav.getByRole('button',{name:'Вторая страница события'})).toHaveAttribute('aria-current','page');
    await nav.getByRole('button',{name:'Структура сайта',exact:true}).click();
    await view.getByRole('button',{name:'Сохранить структуру'}).click();
    await expect(view.getByTestId('storage-status')).toHaveText('Структура сохранена');
    await view.getByRole('button',{name:'Вернуться в Editor'}).click();
    await view.getByRole('region',{name:'Canvas WebPage'}).getByRole('button',{name:'Выбрать Header'}).click();
    await view.getByLabel('Название сайта').fill('Общий Header');
    await view.getByLabel('Подтверждаю изменение общих компонентов').check();
    await view.getByRole('button',{name:'Сохранить Site Shell'}).click();
    await expect(view.getByTestId('storage-status')).toHaveText('Общая оболочка сохранена');
    await view.getByRole('button',{name:'К Workspace'}).click();
    await openAdopted(page,'Сайт круглого стола').click();
    await expect(view.getByRole('region',{name:'Canvas WebPage'})).toContainText('Общий Header');
  } finally{await cleanup(children);}
});

test('Unified Workspace uses exact owner results with responsive sorting, local favorites and Grid/List',async({page},info)=>{
  const children:Instance[]=[];
  try{
    const server=await start(children,adoptionFlags);
    await enter(page,server);
    await createAdopted(page,'Мастерская');
    await createAdopted(page,'Лекторий');
    const lib=libraryMain(page);
    await openAdopted(page,'Мастерская').click();
    const view=visibleStudio(page);
    await view.getByRole('button',{name:'Добавить страницу'}).click();
    await expect(view.getByRole('navigation',{name:'Страницы проекта'}).getByRole('button',{name:'Вторая страница события'})).toHaveAttribute('aria-current','page');
    const writes: string[] = [];
    page.on('request', request => { if (/\/commands\/(apply|create|add|save)-/.test(request.url())) writes.push(request.url()); });
    await view.getByRole('button',{name:'К Workspace'}).click();
    await lib.getByLabel('Сортировка').selectOption('pages');
    await expect(lib.locator('.lib-card').first()).toContainText('Мастерская');
    await expect(lib.locator('.lib-card').first()).toContainText('2 страницы');
    await lib.getByRole('button',{name:'Действия проекта Мастерская'}).click();
    await lib.getByRole('button',{name:'В избранное',exact:true}).click();
    await lib.getByRole('navigation',{name:'Рабочее пространство'}).getByRole('button',{name:'Избранное',exact:true}).click();
    await expect(lib.locator('.lib-card')).toHaveCount(1);
    await lib.getByRole('navigation',{name:'Рабочее пространство'}).getByRole('button',{name:'Все проекты',exact:true}).click();
    for(const width of [1440,1024,801,800,799,768,390,320]){
      await page.setViewportSize({width,height:900});
      const theme=lib.getByLabel('Тема оболочки');
      for(const mode of ['light','dark','system']){
        if(mode==='system') await page.emulateMedia({colorScheme:'dark'});
        await theme.selectOption(mode);
        await expect(page.locator('.zs-platform')).toHaveAttribute('data-zarya-scheme',mode==='light'?'light':'dark');
        await expect.poll(()=>lib.locator('.lib-main').evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(0);
      }
      await lib.getByRole('button',{name:'Список',exact:true}).click();
      await expect(lib.locator('.lib-projects')).toHaveClass(/list/);
      await expect.poll(()=>lib.locator('.lib-main').evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(0);
      await lib.getByRole('button',{name:'Сетка',exact:true}).click();
      if(width===768||width===390)await evidence(page,info,'unified-library-'+width);
    }
    const menuButton=lib.getByRole('button',{name:'Открыть навигацию'});
    await menuButton.press('Enter');
    await expect(page.getByRole('dialog',{name:'Навигация'})).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(menuButton).toBeFocused();
    expect(writes).toEqual([]);

    await page.route('**/commands/list-web-page-documents-v1',async route=>{
      const upstream=await route.fetch();
      const data=await upstream.json();
      if(data.result?.kind==='web-page-list')data.result.truncated=true;
      await route.fulfill({response:upstream,json:data});
    });
    await openAdopted(page,'Лекторий').click();
    await view.getByRole('button',{name:'К Workspace'}).click();
    await expect(lib).toContainText('Показана часть документов');
    await expect(lib.getByRole('option',{name:'По числу страниц'})).toBeDisabled();
    await expect(lib.locator('.lib-card').first()).toContainText('Неполная выдача');
  }finally{await cleanup(children);}
});

test('Unified Workspace resumes and saves a parked draft beyond the real 32-document list', async ({page},info) => {
  test.setTimeout(60000);
  const children:Instance[]=[];
  try {
    const server=await start(children,adoptionFlags);
    await enter(page,server);
    const lib=libraryMain(page);
    const view=visibleStudio(page);
    const openStudios=lib.getByRole('region',{name:'Открытые Studio'});
    const inspector=view.getByRole('complementary',{name:'Inspector WebPage'});
    const a='Первый архив';
    const b='Мастерская с другим вводом';
    const draftA='Несохранённое название первого архива';
    const draftB='Независимый черновик мастерской';
    async function draftHero(value:string) {
      const layers=view.getByRole('navigation',{name:'Слои страницы'});
      await layers.getByRole('button',{name:'Hero',exact:true}).click();
      await inspector.getByLabel(/^Заголовок/).fill(value);
    }
    await createAdopted(page,a);
    await openAdopted(page,a).click();
    await draftHero(draftA);
    const initialA=await view.getByTestId('pilot-revision').textContent();
    await view.getByRole('button',{name:'К Workspace'}).click();
    await lib.getByRole('button',{name:'Действия проекта '+a}).click();
    await lib.getByRole('button',{name:'В избранное',exact:true}).click();

    let boundedList:unknown;
    for(const title of [b,'Дополнительный сайт 2','Дополнительный сайт 3','Дополнительный сайт 4']) {
      await createAdopted(page,title);
      await openAdopted(page,title).click();
      if(title===b) await draftHero(draftB);
      const nav=view.getByRole('navigation',{name:'Страницы проекта'});
      for(let count=2;count<=8;count++){
        await nav.getByRole('button',{name:'Добавить страницу'}).click();
        const newTitle=count===2?'Вторая страница события':'Страница события '+count;
        await expect(nav.getByRole('button',{name:newTitle,exact:true})).toHaveAttribute('aria-current','page');
      }
      if(title===b) {
        await nav.getByRole('button',{name:title,exact:true}).click();
        await expect(inspector.getByLabel(/^Заголовок/)).toHaveValue(draftB);
      }
      if(title==='Дополнительный сайт 4'){
        const list=page.waitForResponse(response=>response.url().endsWith('/commands/list-web-page-documents-v1')&&response.ok());
        await view.getByRole('button',{name:'К Workspace'}).click();
        boundedList=(await (await list).json()).result;
      }else await view.getByRole('button',{name:'К Workspace'}).click();
    }

    expect(boundedList).toMatchObject({truncated:true});
    const {documents}=boundedList as {documents:{title:string}[]};
    expect(documents).toHaveLength(32);
    expect(documents.some(document=>document.title===a)).toBe(false);
    await expect(lib).toContainText('Показана часть документов');
    await expect(openAdopted(page,a)).toHaveCount(0);
    for(const label of ['Избранное','Недавние','Все проекты']){
      await lib.getByRole('navigation',{name:'Рабочее пространство'}).getByRole('button',{name:label,exact:true}).click();
      await expect(openAdopted(page,a)).toHaveCount(0);
      await expect(openStudios.getByRole('button',{name:'Продолжить проект '+a,exact:true})).toBeEnabled();
    }
    await lib.getByLabel('Состояние проекта').selectOption('draft');
    await lib.getByRole('searchbox').fill('Запрос без совпадений');
    await expect(lib.locator('.lib-card')).toHaveCount(0);
    const resumeA=openStudios.getByRole('button',{name:'Продолжить проект '+a,exact:true});
    await expect(resumeA).toHaveAccessibleDescription('Есть правки во вкладке');
    await evidence(page,info,'resume-outside-bounded-list');
    await resumeA.press('Enter');
    await expect(view.getByTestId('pilot-revision')).toHaveText(initialA!);
    await expect(inspector.getByLabel(/^Заголовок/)).toHaveValue(draftA);
    await inspector.getByRole('button',{name:'Применить',exact:true}).click();
    const saved=page.waitForResponse(response=>response.url().endsWith('/commands/save-web-page-v1')&&response.ok());
    await view.getByRole('button',{name:'Сохранить',exact:true}).click();
    const {receipt}=(await (await saved).json()).result;
    expect(receipt.document.revisionId).not.toBe(initialA);
    await expect(view.getByTestId('pilot-revision')).toHaveText(receipt.document.revisionId);
    await expect(view.getByTestId('pilot-digest')).toHaveText(receipt.document.sha256);
    await view.getByRole('button',{name:'К Workspace'}).click();
    await expect(lib.getByRole('searchbox')).toHaveValue('Запрос без совпадений');
    await expect(resumeA).toBeFocused();
    await openStudios.getByRole('button',{name:'Продолжить проект '+b,exact:true}).press('Enter');
    await expect(inspector.getByLabel(/^Заголовок/)).toHaveValue(draftB);
  } finally { await cleanup(children); }
});

test('Unified Workspace recovers an expired Save without losing either project draft', async ({ page }) => {
  test.setTimeout(120_000);
  const pilot = await expiredPilot(adoptionFlags);
  try {
    await enter(page, pilot.instance);
    await createAdopted(page, 'Черновик другого проекта');
    await createAdopted(page, 'Проект с истёкшим receipt');
    await openAdopted(page, 'Черновик другого проекта').click();
    const studio = visibleStudio(page);
    await edit(page, 'Применённый заголовок другого проекта');
    await studio.getByRole('button', { name: 'К Workspace' }).click();
    await openAdopted(page, 'Проект с истёкшим receipt').click();
    await edit(page, 'Сохранённый на сервере заголовок');
    let writes = 0;
    let savedRevision: string | undefined;
    let committedAt = 0;
    page.on('request', request => { if (request.url().endsWith('/commands/save-web-page-v1')) writes++; });
    await page.route('**/commands/save-web-page-v1', async route => {
      const response = await route.fetch({ maxRetries: 0 });
      expect(response.status()).toBe(200);
      savedRevision = (await response.json()).result.receipt.document.revisionId;
      committedAt = performance.now();
      await route.abort('failed');
    }, { times: 1 });
    await studio.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect(studio.getByTestId('storage-status')).toContainText('Исход сохранения неизвестен');
    const heading = studio.getByRole('complementary', { name: 'Inspector WebPage' }).getByLabel(/^Заголовок/);
    await heading.fill('Свежий ручной ввод');
    expect(committedAt).toBeGreaterThan(0);
    await new Promise(resolve => setTimeout(resolve, Math.max(0, 65_100 - (performance.now() - committedAt))));
    expect(performance.now() - committedAt).toBeGreaterThanOrEqual(65_000);
    await pilot.expire();
    const check = studio.getByRole('button', { name: 'Проверить receipt' });
    await check.click();
    await expect(check).toBeDisabled();
    await studio.getByText('Повторная авторизация', { exact: true }).click();
    await reauthorize(page, pilot.instance);
    await expect(check).toBeEnabled();
    await check.click();
    await expect(studio.getByTestId('storage-status')).toContainText('Срок проверки receipt истёк');
    await expect(heading).toHaveValue('Свежий ручной ввод');
    await expect(studio.getByRole('button', { name: 'Закрыть Studio проекта' })).toBeDisabled();
    await studio.getByRole('button', { name: 'К моим документам', exact: true }).click();
    await openAdopted(page, 'Черновик другого проекта').click();
    await expect(studio.getByTestId('storage-status')).toHaveText('Применено в сессии');
    await studio.getByRole('button', { name: 'К Workspace' }).click();
    await libraryMain(page).getByRole('button', { name: 'Продолжить проект Проект с истёкшим receipt' }).click();
    await expect(heading).toHaveValue('Свежий ручной ввод');
    const proof = page.waitForResponse(r => r.url().endsWith('/recovery/save-web-page-v1'));
    await studio.getByRole('button', { name: 'Сверить исходную операцию' }).press('Enter');
    expect((await (await proof).json()).result).toMatchObject({ kind: 'operation-recovered', receipt: { document: { revisionId: savedRevision } } });
    await expect(studio.getByText(/Исходная операция подтверждена/)).toBeFocused();
    await expect(heading).toHaveValue('Свежий ручной ввод');
    await studio.getByRole('button', { name: 'К моим документам', exact: true }).click();
    const recovery = libraryMain(page).getByRole('region', { name: 'Правки после истечения receipt' });
    await recovery.locator('summary').click();
    const [draft] = JSON.parse(await recovery.getByLabel('Правки для ручного копирования').inputValue());
    expect(draft.draft.hero.heading).toBe('Свежий ручной ввод');
    expect(draft.applied.hero.heading).toBe('Сохранённый на сервере заголовок');
    await openAdopted(page, 'Сохранённый на сервере заголовок').click();
    await expect(studio.getByTestId('pilot-revision')).toHaveText(savedRevision!);
    await studio.getByRole('button', { name: 'К Workspace' }).click();
    await openAdopted(page, 'Черновик другого проекта').click();
    await expect(studio.getByTestId('storage-status')).toHaveText('Применено в сессии');
    expect(writes).toBe(1);
  } finally { await pilot.close(); }
});

const navigationRead = '/commands/read-web-page-v1';
const pageA = 'День открытых мастерских';
const pageB = 'Вторая страница события';
const pageC = 'Страница события 3';

async function navigationSite(page: Page, server: Instance, secondProject = false) {
  await enter(page, server);
  await create(page);
  const strip = page.getByRole('navigation', { name: 'Страницы проекта' });
  const ids: Record<string, string> = {};
  for (const title of [pageB, pageC]) {
    const added = page.waitForResponse(r => r.url().endsWith('/commands/add-web-page-document-v1'));
    await strip.getByRole('button', { name: 'Добавить страницу' }).click();
    ids[title] = (await (await added).json()).result.receipt.document.documentId;
    await expect(strip.getByRole('button', { name: title })).toHaveAttribute('aria-current', 'page');
  }
  await strip.getByRole('button', { name: 'Структура сайта' }).click();
  const rows = page.getByRole('list', { name: 'Порядок страниц' });
  const row = (title: string) => rows.getByRole('listitem').filter({ has: page.locator('input[value="' + title + '"]') });
  await row(pageA).getByRole('radio', { name: 'Главная' }).check();
  await row(pageB).getByLabel('Slug').fill('beta');
  await row(pageC).getByLabel('Slug').fill('gamma');
  await page.getByRole('button', { name: 'Сохранить структуру' }).click();
  await expect(page.getByText('Открыта подтверждённая структура сайта.')).toBeVisible();
  await page.getByRole('button', { name: 'К Workspace' }).click();
  const docs = page.getByRole('region', { name: 'Мои документы' });
  if (secondProject) {
    const created = page.waitForResponse(r => r.url().endsWith('/commands/create-web-page-project-v1'));
    await page.getByRole('button', { name: 'Создать проект сайта' }).click();
    const receipt = (await (await created).json()).result.receipt;
    ids.other = receipt.document.documentId;
    ids.otherProject = receipt.revision.projectId;
    const mine = docs.getByRole('region', { name: /^Проект сайта/ }).filter({ hasNot: page.getByRole('button', { name: pageB, exact: true }) });
    await mine.getByRole('button', { name: pageA, exact: true }).click();
    await edit(page, 'Другой проект');
    await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect(page.getByTestId('storage-status')).toHaveText('Сохранено');
    await page.getByRole('button', { name: 'К Workspace' }).click();
  }
  await docs.getByRole('button', { name: pageA, exact: true }).click();
  await expect(strip.getByRole('button', { name: pageA, exact: true })).toHaveAttribute('aria-current', 'page');
  return { ids, strip, docs };
}

async function openSitePreview(page: Page) {
  await page.getByRole('navigation', { name: 'Страницы проекта' }).getByRole('button', { name: 'Структура сайта' }).click();
  await page.getByRole('button', { name: 'Preview сайта', exact: true }).click();
  const preview = page.getByRole('region', { name: 'Preview сайта' });
  await expect(preview.locator('article').getByRole('heading', { name: pageA, exact: true })).toBeVisible();
  return preview;
}

async function holdNavigationRead(page: Page, documentId: string, failure = false, projectRevisionId?: string) {
  let release = () => {}, started = (_request: Request) => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  const dispatched = new Promise<Request>(resolve => { started = resolve; });
  const matches = (request: { url(): string; postDataJSON(): { documentId?: string; revision?: {id:string} } }) =>
    request.url().endsWith(navigationRead) && request.postDataJSON().documentId === documentId
    && (!projectRevisionId || request.postDataJSON().revision?.id === projectRevisionId);
  const pattern = '**' + navigationRead;
  let intercepted = false;
  await page.route(pattern, async route => {
    if (intercepted || !matches(route.request())) { await route.fallback(); return; }
    intercepted = true;
    started(route.request());
    await gate;
    if (route.request().failure()) return;
    if (failure) await route.fulfill({ status: 503, json: { scope: WEB_PAGE_WORKSPACE_HTTP_SCOPE, error: 'C_CAPACITY', outcome: 'NOT_ADMITTED' } });
    else await route.continue();
  });
  return { dispatched, release, matches, async finish() {
    const response = page.waitForResponse(r => matches(r.request()));
    release();
    const completed = await response;
    await completed.finished();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    return completed.status();
  } };
}

for (const failure of [false, true]) {
  test('navigation race: late B ' + (failure ? 'failure' : 'success') + ' leaves Preview C selected', async ({ page }, info) => {
    const children: Instance[] = [];
    try {
      const server = await start(children);
      const { ids, strip } = await navigationSite(page, server);
      await edit(page, 'Применённый заголовок A');
      await page.getByLabel(/^Основной текст/).fill('Неприменённый текст A · 😀');
      const preview = await openSitePreview(page);
      await preview.getByRole('link', { name: pageB, exact: true }).click();
      await expect(preview.locator('article').getByRole('heading', { name: pageB, exact: true })).toBeVisible();
      const editPreview = preview.getByRole('button', { name: 'Редактировать эту страницу' });
      const late = await holdNavigationRead(page, ids[pageB], failure);
      let writes = 0;
      page.on('request', request => { if (request.url().endsWith('/commands/save-web-page-v1')) writes++; });
      try {
        await editPreview.press('Enter');
        await late.dispatched;
        await preview.getByRole('link', { name: pageC, exact: true }).click();
        await expect(preview.locator('article').getByRole('heading', { name: pageC, exact: true })).toBeVisible();
        expect(await late.finish()).toBe(failure ? 503 : 200);
        await evidence(page, info, failure ? 'late-B-failure' : 'late-B-success');
        await expect(preview.locator('article').getByRole('heading', { name: pageC, exact: true })).toBeVisible();
        await expect(page.getByTestId('storage-status')).toHaveCount(0);
        expect(writes).toBe(0);
        await editPreview.press('Enter');
        await expect(strip.getByRole('button', { name: pageC, exact: true })).toHaveAttribute('aria-current', 'page');
        await edit(page, 'Сохраняется только страница C');
        const response = page.waitForResponse(r => r.url().endsWith('/commands/save-web-page-v1'));
        await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
        const committed = (await (await response).json()).result.receipt;
        expect(committed.document.documentId).toBe(ids[pageC]);
        expect(writes).toBe(1);
        await strip.getByRole('button', { name: pageA, exact: true }).click();
        await page.getByRole('navigation', { name: 'Слои страницы' }).getByRole('button', { name: 'Hero', exact: true }).press('Enter');
        await expect(page.getByLabel(/^Заголовок/)).toHaveValue('Применённый заголовок A');
        await expect(page.getByLabel(/^Основной текст/)).toHaveValue('Неприменённый текст A · 😀');
      } finally { late.release(); }
    } finally { await cleanup(children); }
  });
}

test('navigation race: A → B → C accepts responses in reverse order', async ({ page }) => {
  const children: Instance[] = [];
  try {
    const server = await start(children);
    const { ids, strip } = await navigationSite(page, server);
    const slowB = await holdNavigationRead(page, ids[pageB]);
    try {
      await strip.getByRole('button', { name: pageB, exact: true }).click();
      await slowB.dispatched;
      const slowC = await holdNavigationRead(page, ids[pageC]);
      try {
        await strip.getByRole('button', { name: pageC, exact: true }).click();
        await slowC.dispatched;
        expect(await slowC.finish()).toBe(200);
        await expect(strip.getByRole('button', { name: pageC, exact: true })).toHaveAttribute('aria-current', 'page');
        const savedStatus = await page.getByTestId('storage-status').textContent();
        expect(await slowB.finish()).toBe(200);
        await expect(strip.getByRole('button', { name: pageC, exact: true })).toHaveAttribute('aria-current', 'page');
        await expect(page.getByTestId('storage-status')).toHaveText(savedStatus!);
      } finally { slowC.release(); }
    } finally { slowB.release(); }
  } finally { await cleanup(children); }
});

test('navigation race: leaving for another project discards a pending page response', async ({ page }) => {
  const children: Instance[] = [];
  try {
    const server = await start(children);
    const { ids, docs, strip } = await navigationSite(page, server, true);
    const late = await holdNavigationRead(page, ids[pageB]);
    try {
      await strip.getByRole('button', { name: pageB, exact: true }).click();
      await late.dispatched;
      await page.getByRole('button', { name: 'К Workspace', exact: true }).click();
      await docs.getByRole('button', { name: 'Другой проект', exact: true }).click();
      await expect(page.getByRole('heading', { level: 1, name: 'Другой проект' })).toBeVisible();
      expect(await late.finish()).toBe(200);
      await expect(page.getByRole('heading', { level: 1, name: 'Другой проект' })).toBeVisible();
      await expect(strip.getByRole('button', { name: pageB, exact: true })).toHaveCount(0);
      await page.getByText('Подтверждённая ревизия', { exact: true }).click();
      const ref = JSON.parse(await page.getByLabel('Ссылка на ревизию').inputValue());
      expect(ref.documentId).toBe(ids.other);
      expect(ref.revision.projectId).toBe(ids.otherProject);
    } finally { late.release(); }
  } finally { await cleanup(children); }
});

test('navigation race: a current expired session requires reauthorization before opening the page', async ({ page }) => {
  const pilot = await expiredPilot();
  try {
    const { ids, strip } = await navigationSite(page, pilot.instance);
    const late = await holdNavigationRead(page, ids[pageB]);
    try {
      await strip.getByRole('button', { name: pageB, exact: true }).click();
      await late.dispatched;
      await pilot.expire();
      expect(await late.finish()).toBe(401);
      await expect(page.getByTestId('storage-status')).toContainText('Сессия недействительна');
      await expect(strip.getByRole('button', { name: pageA, exact: true })).toHaveAttribute('aria-current', 'page');
      await page.getByText('Повторная авторизация', { exact: true }).click();
      await reauthorize(page, pilot.instance);
      await expect(page.getByText('Сессия обновлена для владельца этой ревизии.')).toBeVisible();
      await strip.getByRole('button', { name: pageB, exact: true }).click();
      await expect(strip.getByRole('button', { name: pageB, exact: true })).toHaveAttribute('aria-current', 'page');
    } finally { late.release(); }
  } finally { await pilot.close(); }
});


test('navigation race: changing the editor mode keeps the current document when B replies', async ({ page }) => {
  const children: Instance[] = [];
  try {
    const server = await start(children);
    const { ids, strip } = await navigationSite(page, server);
    const late = await holdNavigationRead(page, ids[pageB]);
    try {
      await strip.getByRole('button', { name: pageB, exact: true }).click();
      await late.dispatched;
      await page.getByRole('button', { name: 'Preview', exact: true }).click();
      await expect(page.getByRole('region', { name: 'Preview WebPage' })).toBeVisible();
      expect(await late.finish()).toBe(200);
      await expect(page.getByRole('region', { name: 'Preview WebPage' })).toBeVisible();
      await expect(strip.getByRole('button', { name: pageA, exact: true })).toHaveAttribute('aria-current', 'page');
    } finally { late.release(); }
  } finally { await cleanup(children); }
});

test('navigation race: an obsolete session failure cannot replace the result of reauthorization', async ({ page }) => {
  const pilot = await expiredPilot();
  try {
    const { ids, strip } = await navigationSite(page, pilot.instance);
    const late = await holdNavigationRead(page, ids[pageB]);
    try {
      await strip.getByRole('button', { name: pageB, exact: true }).click();
      await late.dispatched;
      await pilot.expire();
      await page.getByText('Повторная авторизация', { exact: true }).click();
      await reauthorize(page, pilot.instance);
      await expect(page.getByText('Сессия обновлена для владельца этой ревизии.')).toBeVisible();
      expect(await late.finish()).toBe(401);
      await expect(page.getByTestId('storage-status')).toHaveText('Открыта подтверждённая ревизия');
      await expect(strip.getByRole('button', { name: pageA, exact: true })).toHaveAttribute('aria-current', 'page');
      await strip.getByRole('button', { name: pageB, exact: true }).click();
      await expect(strip.getByRole('button', { name: pageB, exact: true })).toHaveAttribute('aria-current', 'page');
    } finally { late.release(); }
  } finally { await pilot.close(); }
});


const recoveryCreate = 'create-web-page-project-v1';
const recoveryAddPage = 'add-web-page-document-v1';

async function loseCommittedReceipt(page: Page, operation: string, action: Locator) {
  const commands: Array<string | null> = [], checks: Array<string | null> = [];
  page.on('request', request => {
    if (request.url().endsWith('/commands/' + operation)) commands.push(request.postData());
    if (request.url().endsWith('/status/' + operation)) checks.push(request.postData());
  });
  let commitTime = 0, revision = '', documentId = '';
  await page.route('**/commands/' + operation, async route => {
    const response = await route.fetch({ maxRetries: 0 });
    expect(response.status()).toBe(200);
    const { result } = await response.json();
    expect(result.kind).toBe('committed');
    revision = result.receipt.revision.id;
    documentId = result.receipt.document.documentId;
    commitTime = performance.now();
    await route.abort('failed');
  }, { times: 1 });
  await action.click();
  await expect(page.getByTestId('storage-status')).toContainText('Исход сохранения неизвестен');
  expect(revision).not.toBe('');
  expect(documentId).not.toBe('');

  return {
    commands, checks, revision, documentId,
    async check(expectedStatus: 401 | 410) {
      const response = page.waitForResponse(r => r.url().endsWith('/status/' + operation));
      await page.getByRole('button', { name: 'Проверить receipt' }).click();
      const reply = await response;
      expect(reply.status()).toBe(expectedStatus);
      if (expectedStatus === 410) {
        const { result } = await reply.json();
        expect(result.kind).toBe('receipt-expired');
        expect(result.receipt).toBeUndefined();
      }
    },
    async waitForDeadline() {
      await new Promise(resolve => setTimeout(resolve, Math.max(0, 65_100 - (performance.now() - commitTime))));
      const elapsed = performance.now() - commitTime;
      expect(elapsed).toBeGreaterThanOrEqual(65_000);
      return elapsed;
    },
  };
}

for (const authFirst of [false, true]) {
  test(`recovery lifecycle keeps both Inspector versions via ${authFirst ? '401 then 410' : '410 then 401'}`, async ({ page }, info) => {
    test.setTimeout(115_000);
    const pilot = await expiredPilot();
    try {
      await enter(page, pilot.instance);
      await create(page);
      const pages = page.getByRole('navigation', { name: 'Страницы проекта' });
      const add = pages.getByRole('button', { name: 'Добавить страницу' });
      const a = 'День открытых мастерских', b = 'Вторая страница события';
      const workspace = page.getByRole('button', { name: 'К Workspace', exact: true });
      const documents = page.getByRole('region', { name: 'Мои документы' });
      const recover = page.getByRole('button', { name: 'К моим документам', exact: true });
      await add.click();
      await expect(pages.getByRole('button', { name: b, exact: true })).toHaveAttribute('aria-current', 'page');
      await workspace.click();
      await documents.getByRole('button', { name: a, exact: true }).click();
      await expect(pages.getByRole('button', { name: a, exact: true })).toHaveAttribute('aria-current', 'page');
      const applied = 'Применённый текст · 😀', draft = 'Неприменённый текст · 🧭';
      await edit(page, 'Применённый заголовок', applied);
      await page.getByLabel(/^Основной текст/).fill(draft);

      const lost = await loseCommittedReceipt(page, recoveryAddPage, add);
      const elapsed = await lost.waitForDeadline();
      if (!authFirst) {
        await lost.check(410);
        await expect(recover).toBeEnabled();
      }
      await pilot.expire();
      if (authFirst) {
        await lost.check(401);
      } else {
        const denied = page.waitForResponse(r => r.url().endsWith('/commands/read-web-page-v1'));
        await pages.getByRole('button', { name: b, exact: true }).click();
        expect((await denied).status()).toBe(401);
      }
      await page.getByText('Повторная авторизация', { exact: true }).click();
      await reauthorize(page, pilot.instance);
      await expect(page.getByText('Сессия обновлена для владельца этой ревизии.')).toBeVisible();
      if (authFirst) await lost.check(410);

      await expect(page.getByLabel(/^Основной текст/)).toHaveValue(draft);
      const recoveryAvailable = (await recover.count()) === 1 && await recover.isEnabled();
      expect.soft(recoveryAvailable, 'Receipt recovery must survive replacement of the session').toBe(true);
      expect.soft(await add.isDisabled(), 'Adding a page must remain blocked').toBe(true);
      let copy: Awaited<ReturnType<Page['getByLabel']>>;
      if (recoveryAvailable) {
        await recover.click();
        const recovery = page.getByRole('region', { name: 'Правки после истечения receipt' });
        await recovery.locator('summary').click();
        copy = recovery.getByLabel('Правки для ручного копирования');
      } else {
        // Capture the former Workspace fallback for the before run.
        await workspace.click();
        copy = page.getByLabel('Правки для ручного копирования');
      }
      const [entry] = JSON.parse(await copy.inputValue());
      writeFileSync(info.outputPath('receipt-order.json'), JSON.stringify({
        elapsed, authFirst, recoveryAvailable, commands: lost.commands.length, checks: lost.checks.length,
        applied: entry.applied?.hero?.body?.text, draft: entry.draft?.hero?.body ?? entry.hero?.body,
      }, null, 2));
      expect.soft(entry.applied?.hero?.body?.text).toBe(applied);
      expect(entry.draft?.hero?.body ?? entry.hero.body).toBe(draft);
      if (recoveryAvailable) {
        const added = documents.getByRole('button', { name: 'Страница события 3', exact: true });
        await expect(added).toHaveCount(1);
        const read = page.waitForResponse(r => r.url().endsWith('/commands/read-web-page-v1') && r.status() === 200);
        await added.click();
        expect((await read).request().postDataJSON()).toMatchObject({ documentId: lost.documentId, revision: { id: lost.revision } });
        await expect(page.getByRole('region', { name: 'Правки после истечения receipt' })).toBeVisible();
      }
      expect(lost.commands).toHaveLength(1);
      expect(lost.checks).toEqual(authFirst ? [lost.commands[0], lost.commands[0]] : [lost.commands[0]]);
    } finally { await pilot.close(); }
  });
}

for (const authFirst of [false, true]) {
  test(`operation recovery identity blocks Create via ${authFirst ? '401 then 410' : '410 then 401'}`, async ({ page }, info) => {
    test.setTimeout(120_000);
    const pilot = await expiredPilot();
    try {
      await enter(page, pilot.instance);
      await create(page);
      const original = JSON.parse(await page.getByLabel('Ссылка на ревизию').inputValue());
      const existing = 'Другой проект';
      await edit(page, existing);
      await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
      await expect(page.getByTestId('storage-status')).toHaveText('Сохранено');
      const workspace = page.getByRole('button', { name: 'К Workspace', exact: true });
      await workspace.click();
      const documents = page.getByRole('region', { name: 'Мои документы' });
      const other = documents.getByRole('button', { name: existing, exact: true });
      const created = documents.getByRole('button', { name: 'День открытых мастерских', exact: true });
      const createButton = page.getByRole('button', { name: 'Создать проект сайта', exact: true });
      await expect(other).toBeVisible();
      const lost = await loseCommittedReceipt(page, recoveryCreate, createButton);
      const elapsed = await lost.waitForDeadline();
      if (!authFirst) await lost.check(410);
      await pilot.expire();
      if (authFirst) {
        await lost.check(401);
      } else {
        const denied = page.waitForResponse(r => r.url().endsWith('/commands/read-web-page-v1'));
        await other.click();
        expect((await denied).status()).toBe(401);
      }
      await page.getByText('Повторная авторизация', { exact: true }).click();
      await reauthorize(page, pilot.instance);
      await expect(page.getByText('Сессия Workspace обновлена.')).toBeVisible();
      if (authFirst) await lost.check(410);
      await expect(createButton).toBeDisabled();

      if (authFirst) {
        await page.getByText('Открыть историческую ревизию', { exact: true }).click();
        await page.getByLabel('Ссылка на ревизию').fill(JSON.stringify(original));
        await page.getByRole('button', { name: 'Открыть ревизию', exact: true }).click();
      } else await other.click();
      await expect(page.getByTestId('pilot-revision')).not.toBeEmpty();
      const opened = JSON.parse(await page.getByLabel('Ссылка на ревизию').inputValue());
      expect(opened.documentId).toBe(original.documentId);
      expect(opened.revision.id === original.revision.id).toBe(authFirst);
      await workspace.click();
      const blocked = await createButton.isDisabled();
      if (!blocked) {
        // An explicit retry on the baseline demonstrates duplication.
        await createButton.click();
        await expect(created).toHaveCount(2);
      }
      writeFileSync(info.outputPath('operation-identity.json'), JSON.stringify({
        elapsed, authFirst, blocked, writes: lost.commands.length, createdProjects: await created.count(),
      }, null, 2));
      expect(blocked, 'Opening another project or a historical revision must not resolve recovery').toBe(true);

      await expect(created).toHaveCount(1);
      await created.click();
      await expect(page.getByTestId('pilot-revision')).not.toBeEmpty();
      const current = JSON.parse(await page.getByLabel('Ссылка на ревизию').inputValue());
      expect(current).toMatchObject({ documentId: lost.documentId, revision: { id: lost.revision } });
      await workspace.click();
      await expect(createButton).toBeDisabled();

      const reconcile = page.getByRole('button', { name: 'Сверить исходную операцию', exact: true });
      const path = '/recovery/' + recoveryCreate;
      await page.route('**' + path, route => route.fulfill({ status: 503 }), { times: 1 });
      await reconcile.click();
      await expect(page.getByText('Не удалось подтвердить исходную операцию. Повторите сверку.')).toBeVisible();
      await expect(createButton).toBeDisabled();
      const response = page.waitForResponse(r => r.url().endsWith(path));
      await reconcile.click();
      const proof = await response;
      expect(proof.status()).toBe(200);
      expect(proof.request().postData()).toBe(lost.commands[0]);
      const proofResult = (await proof.json()).result;
      expect(proofResult).toMatchObject({ kind: 'operation-recovered', receipt: {
        document: { documentId: lost.documentId }, revision: { id: lost.revision, projectId: current.revision.projectId },
      } });
      await expect(page.getByText(/Исходная операция подтверждена/)).toBeVisible();
      await page.setViewportSize({ width: 320, height: 800 });
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
      await expect(created).toHaveCount(1);
      await expect(createButton).toBeEnabled();
      expect(lost.commands).toHaveLength(1);
      expect(lost.checks).toEqual(authFirst ? [lost.commands[0], lost.commands[0]] : [lost.commands[0]]);
      writeFileSync(info.outputPath('operation-identity.json'), JSON.stringify({
        elapsed, authFirst, blocked, temporaryStatus: 503, writes: lost.commands.length, createdProjects: await created.count(),
        proof: { operationId: proofResult.operationId, projectId: current.revision.projectId, documentId: lost.documentId, revision: lost.revision },
      }, null, 2));
    } finally { await pilot.close(); }
  });
}


for (const authFirst of [false, true]) {
  test(`Unified Workspace keeps Operation Recovery for Create via ${authFirst ? '401 then 410' : '410 then 401'}`, async ({page}, info) => {
    test.setTimeout(120_000);
    const pilot = await expiredPilot(adoptionFlags);
    try {
      await enter(page, pilot.instance);
      const unrelated = 'Независимый сайт';
      const target = 'Проект с потерянным ответом';
      await createAdopted(page, unrelated);
      await openAdopted(page, unrelated).click();
      const studio = visibleStudio(page);
      const back = studio.getByRole('button', { name: 'К Workspace', exact: true });
      await expect(studio.getByTestId('pilot-revision')).not.toBeEmpty();
      const original = await studio.getByLabel('Ссылка на ревизию').inputValue();
      await edit(page, 'Независимый сайт · новая ревизия');
      await studio.getByRole('button', { name: 'Сохранить', exact: true }).press('Enter');
      await expect(studio.getByTestId('storage-status')).toHaveText('Сохранено');
      await studio.getByRole('button', { name: 'Закрыть Studio проекта' }).click();

      const lib = libraryMain(page);
      const create = lib.getByRole('button', { name: 'Создать проект', exact: true });
      await create.first().click();
      const dialog = page.getByRole('dialog', { name: 'Создать проект' });
      await dialog.getByLabel('Заголовок первой страницы').fill(target);
      const lost = await loseCommittedReceipt(page, recoveryCreate, dialog.getByRole('button', { name: 'Создать сайт' }));
      const elapsed = await lost.waitForDeadline();
      if (!authFirst) await lost.check(410);
      await pilot.expire();
      if (authFirst) {
        await lost.check(401);
        await lib.getByText('Повторная авторизация', { exact: true }).click();
        await reauthorize(page, pilot.instance, 'foreignCode');
        await expect(lib.getByText('Сессию для этого Workspace подтвердить не удалось.')).toBeVisible();
        await reauthorize(page, pilot.instance);
        await expect(lib.getByRole('button', { name: 'Проверить receipt' })).toBeEnabled();
        await lost.check(410);
      } else {
        const card = lib.getByRole('button', {name: /^Открыть проект Независимый сайт/});
        const denied = page.waitForResponse(r => r.url().endsWith(navigationRead)
          && r.request().postDataJSON().documentId === JSON.parse(original).documentId && r.status() === 401);
        await card.click();
        expect((await denied).status()).toBe(401);
        await studio.getByText('Повторная авторизация', { exact: true }).click();
        await reauthorize(page, pilot.instance);
        const retryOpen = studio.getByRole('button', { name: 'Повторить открытие' });
        await expect(retryOpen).toBeEnabled();
        await retryOpen.press('Enter');
        await expect(studio.getByTestId('pilot-revision')).not.toBeEmpty();
        await expect(studio.getByLabel('Ссылка на ревизию')).not.toHaveValue(original);
        await studio.getByRole('button', { name: 'Закрыть Studio проекта' }).click();
      }
      await expect(create.first()).toBeDisabled();
      await lib.getByText('Открыть историческую ревизию', { exact: true }).click();
      await lib.getByLabel('Ссылка на ревизию').fill(original);
      await lib.getByRole('button', { name: 'Открыть ревизию', exact: true }).press('Enter');
      await expect(studio.getByLabel('Ссылка на ревизию')).toHaveValue(original);
      await back.click();
      await expect(create.first()).toBeDisabled();
      await openAdopted(page, target).click();
      await expect(studio.getByTestId('pilot-revision')).not.toBeEmpty();
      const current = JSON.parse(await studio.getByLabel('Ссылка на ревизию').inputValue());
      expect(current).toMatchObject({ documentId: lost.documentId, revision: { id: lost.revision } });
      await back.click();
      await expect(create.first()).toBeDisabled();

      const verify = lib.getByRole('button', { name: 'Сверить исходную операцию' });
      const endpoint = '/recovery/' + recoveryCreate;
      await page.route('**' + endpoint, route => route.fulfill({ status: 503 }), { times: 1 });
      await verify.press('Enter');
      await expect(lib.getByText('Не удалось подтвердить исходную операцию. Повторите сверку.')).toBeVisible();
      await expect(create.first()).toBeDisabled();
      const result = page.waitForResponse(r => r.url().endsWith(endpoint));
      await verify.press('Enter');
      const response = await result;
      expect(response.status()).toBe(200);
      expect(response.request().postData()).toBe(lost.commands[0]);
      expect((await response.json()).result).toMatchObject({ kind:'operation-recovered', receipt: {
        document: { documentId: lost.documentId }, revision: { projectId:current.revision.projectId, id:lost.revision },
      } });
      await expect(lib.getByText(/Исходная операция подтверждена/)).toBeFocused();
      await page.setViewportSize({width:320,height:800});
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
      await expect(create.first()).toBeEnabled();
      await expect(openAdopted(page,target)).toHaveCount(1);
      expect(lost.commands).toHaveLength(1);
      expect(lost.checks).toEqual(authFirst ? [lost.commands[0], lost.commands[0]] : [lost.commands[0]]);
      await create.first().press('Enter');
      await expect(dialog.getByLabel('Заголовок первой страницы')).toHaveValue('');
      expect(lost.commands).toHaveLength(1);
      writeFileSync(info.outputPath('workspace-operation-identity.json'), JSON.stringify({
        elapsed, authFirst, writes:lost.commands.length, created:1, result:current,
      }, null, 2));
    } finally { await pilot.close(); }
  });
}

test('Studio resumes an interrupted first open after aborting the obsolete request', async ({page}) => {
  const children: Instance[] = [];
  try {
    await enter(page, await start(children, adoptionFlags));
    const saved = page.waitForResponse(r => r.url().endsWith('/commands/create-web-page-project-v1'));
    await createAdopted(page,'Маршруты');
    const receipt = (await (await saved).json()).result.receipt;
    await createAdopted(page,'Альбом');
    await openAdopted(page,'Альбом').click();
    await edit(page,'Черновик альбома');
    const studio = visibleStudio(page);
    await studio.getByRole('button',{name:'К Workspace'}).click();
    await expect(libraryMain(page).locator('.lib-mini')).toHaveCount(2);

    const writes: string[] = [];
    page.on('request', r => { if (/\/commands\/(create|add|save)-/.test(r.url())) writes.push(r.url()); });
    const delayed = await holdNavigationRead(page,receipt.document.documentId,true);
    await openAdopted(page,'Маршруты').click();
    const obsolete = await delayed.dispatched;
    const aborted = page.waitForEvent('requestfailed', { predicate: request => request === obsolete });
    await studio.getByRole('button',{name:'В библиотеку'}).click();
    await libraryMain(page).getByRole('button',{name:'Продолжить проект Маршруты'}).press('Enter');
    expect((await aborted).failure()?.errorText).toBe('net::ERR_ABORTED');
    delayed.release();
    await expect(studio.getByTestId('pilot-revision')).toHaveText(receipt.document.revisionId);
    await expect(studio.getByRole('button',{name:'Повторить открытие'})).toHaveCount(0);
    await studio.getByRole('button',{name:'К Workspace'}).click();
    await openAdopted(page,'Альбом').click();
    await expect(studio.getByRole('region',{name:'Canvas WebPage'})).toContainText('Черновик альбома');
    expect(writes).toEqual([]);
  } finally { await cleanup(children); }
});

test('switching Studio frees the server slot of a parked foreground read', async ({ page }, info) => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'zarya-read-cancellation-'));
  const sessions = new CTestSessions();
  const access = createBrowserAccess(sessions);
  const verifier = join(directory, 'verifier.json');
  const budgetId = randomUUID();
  const usage = new UsageLedger(directory, { id: budgetId, cap: 10, reserve: 6 }, true);
  const provider = createFakeBudgetProvider(directory, budgetId, true, syntheticHeading);
  let server: Awaited<ReturnType<typeof startCTestHttp>> | undefined;
  let announce = () => {}, release = () => {};
  const entered = new Promise<void>(resolve => { announce = resolve; });
  const barrier = new Promise<void>(resolve => { release = resolve; });
  let holdNext = false;
  try {
    await provisionDevPassword(verifier, Buffer.from(fixturePassword));
    const dist = join(dirname(program), 'dist-pilot');
    const assets = new Map<string, CWebAsset>([['/', {
      mediaType: 'text/html; charset=utf-8',
      body: Buffer.from(readFileSync(join(dist, 'index.html'), 'utf8').replace('<html lang="ru">',
        '<html lang="ru" data-unified-workspace="enabled" data-fake-ai="enabled" data-ai-budget="enabled">')),
    }]]);
    for (const name of readdirSync(join(dist, 'assets'))) {
      const mediaType = name.endsWith('.js') ? 'text/javascript' : name.endsWith('.css') ? 'text/css'
        : name.endsWith('.woff2') ? 'font/woff2' : 'font/woff';
      assets.set('/assets/' + name, { mediaType, body: readFileSync(join(dist, 'assets', name)) });
    }
    for (const icon of ['/ds/close-1.svg', '/icons/globe-01.svg']) {
      assets.set(icon, { mediaType: 'image/svg+xml', body: readFileSync(join(dirname(program), '../../public', icon)) });
    }
    const runtime = server = await startCTestHttp({ sessions, beforeDispatch: async () => {
      if (!holdNext) return;
      holdNext = false;
      announce();
      await barrier;
    }, webPageProfile: { assets, workspace: true, site: true, components: true,
      browserAccess: { ...access, devPassword: { verify: createDevPasswordGate(verifier), grantOwner: access.grantOwner } },
      headingProposal: { parse: parseHeadingProposal, propose: createPilotHeadingProposal({ ledger: usage, send: provider.send }),
        budgetStatus: (account, projectId, operationId, confirmUnregistered) => usage.snapshot({ account, projectId }, operationId, confirmUnregistered) },
    } });

    await page.goto(runtime.url);
    await submitPassword(page, 'Войти');
    async function createPinned(title: string) {
      const response = page.waitForResponse(item => item.url().endsWith('/commands/create-web-page-project-v1'));
      await createAdopted(page, title);
      return (await (await response).json()).result.receipt;
    }
    const a = await createPinned('Атлас очереди');
    const b = await createPinned('Музей очереди');
    await page.waitForLoadState('networkidle');
    const writes: string[] = [], proposals: string[] = [], reads: string[] = [];
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (/\/commands\/(apply|create|add|save)-/.test(path)) writes.push(path);
      if (path === HEADING_PROPOSAL_ROUTE) proposals.push(path);
      if (path.endsWith(navigationRead)) reads.push(request.postDataJSON().projectId);
    });
    const rows = () => ['projects', 'revisions', 'web_documents', 'web_revisions', 'receipts', 'operation_status', 'audit']
      .map(table => runtime.repository.database.prepare('SELECT count(*) AS n FROM ' + table).get()?.n);
    const before = rows();
    const studio = visibleStudio(page);
    const matchRead = (request: Request, projectId: string) => request.url().endsWith(navigationRead) && request.postDataJSON().projectId === projectId;
    const pinned = async (target: typeof a) => {
      await expect(studio).toHaveAttribute('data-library-session', target.projectId);
      await expect(studio.getByTestId('pilot-revision')).toHaveText(target.document.revisionId);
      await expect(studio.getByTestId('pilot-digest')).toHaveText(target.document.sha256);
      expect(JSON.parse(await studio.getByLabel('Ссылка на ревизию').inputValue())).toEqual({
        documentId: target.document.documentId, revision: target.revision,
      });
    };

    holdNext = true;
    const aRequest = page.waitForRequest(request => matchRead(request, a.projectId));
    const cancelled = page.waitForEvent('requestfailed', { predicate: request => matchRead(request, a.projectId) });
    await openAdopted(page, 'Атлас очереди').click();
    await Promise.all([aRequest, entered]);
    expect(runtime.stats()).toMatchObject({ active: 1, queued: 0 });
    await studio.getByRole('button', { name: 'В библиотеку', exact: true }).press('Enter');
    const bResponse = page.waitForResponse(response => matchRead(response.request(), b.projectId));
    await openAdopted(page, 'Музей очереди').press('Enter');
    // The test only releases A's server barrier in finally. B must finish while it is held.
    const result = await bResponse;
    expect({ status: result.status(), error: result.ok() ? null : (await result.json()).error },
      'B must receive its pinned page while the A barrier is still closed').toEqual({ status: 200, error: null });
    expect((await cancelled).failure()?.errorText).toBe('net::ERR_ABORTED');
    await pinned(b);
    await edit(page, 'Применено в Музее', 'Применённый черновик Музея');
    await studio.getByLabel(/^Основной текст/).fill('Неприменённый черновик Музея');
    await studio.getByRole('button', { name: 'К Workspace' }).press('Enter');
    await libraryMain(page).getByRole('button', { name: 'Продолжить проект Атлас очереди' }).press('Enter');
    await pinned(a);
    await expect(studio.getByRole('region', { name: 'Canvas WebPage' })).not.toContainText('Применённый черновик Музея');
    await studio.getByRole('button', { name: 'К Workspace' }).press('Enter');
    await libraryMain(page).getByRole('button', { name: 'Продолжить проект Музей очереди' }).press('Enter');
    await pinned(b);
    await expect(studio.getByRole('region', { name: 'Canvas WebPage' })).toContainText('Применённый черновик Музея');
    await expect(studio.getByLabel(/^Основной текст/)).toHaveValue('Неприменённый черновик Музея');
    await expect.poll(() => runtime.stats().active + runtime.stats().queued).toBe(0);
    expect(reads).toEqual([a.projectId, b.projectId, a.projectId]);
    expect(rows()).toEqual(before);
    expect(writes).toEqual([]);
    expect(proposals).toEqual([]);
    await budgetCounters(join(directory, 'volumes.json'), writes.length, info, 0);
    await info.attach('foreground-slot', { body: JSON.stringify({
      bStatus: result.status(), barrierReleased: false, aReadAborted: true, snapshotPreserved: true,
      stats: runtime.stats(), readRequests: reads.length, writes: writes.length, proposals: proposals.length,
    }), contentType: 'application/json' });
  } finally {
    release();
    await server?.close();
    usage.close(); provider.close();
    if (server) for (const volume of [server.main, server.volume]) rmSync(volume.directory, { recursive: true });
    rmSync(directory, { recursive: true });
  }
});

test('Studio restores the pinned Preview route and document after repeated project switches', async ({page},info) => {
  const children: Instance[] = [];
  try {
    await enter(page, await start(children, adoptionFlags));
    await createAdopted(page,'Атлас');
    await createAdopted(page,'Музей');
    await openAdopted(page,'Атлас').click();
    const studio = visibleStudio(page);
    const nav = studio.getByRole('navigation',{name:'Страницы проекта'});
    const added = page.waitForResponse(r=>r.url().endsWith('/commands/add-web-page-document-v1'));
    await nav.getByRole('button',{name:'Добавить страницу'}).click();
    const target = (await (await added).json()).result.receipt.document;
    await edit(page,pageB,'Применённый текст атласа');
    await studio.getByLabel(/^Основной текст/).fill('Неприменённый текст атласа');
    await nav.getByRole('button',{name:'Структура сайта'}).click();
    const row = studio.getByRole('listitem').filter({has:page.locator('input[value="Вторая страница события"]')});
    await row.getByLabel('Slug').fill('routes');
    await studio.getByRole('button',{name:'Сохранить структуру'}).click();
    await expect(studio.getByTestId('storage-status')).toHaveText('Структура сохранена');
    await studio.getByRole('button',{name:'Preview сайта',exact:true}).click();
    const preview = studio.getByRole('region',{name:'Preview сайта'});
    const pageLink = preview.getByRole('link',{name:pageB,exact:true}).first();
    if (await pageLink.count()) await pageLink.click();
    else await preview.getByLabel('Страница Preview').selectOption(target.documentId);
    const heading = preview.locator('article').getByRole('heading',{name:pageB,exact:true});
    await expect(heading).toBeVisible();
    const atlas = await studio.getAttribute('data-library-session');
    const attempts: string[] = [];
    const snapshots = [];
    const writes: string[] = [];
    page.on('request', r=>{ if (/\/commands\/(apply|create|add|save)-/.test(r.url())) writes.push(r.url()); });
    for (let i=0; i<2; i++) {
      await studio.getByRole('button',{name:'К Workspace'}).click();
      await openAdopted(page,'Музей').click();
      if (i===0) await edit(page,'Черновик музея');
      await expect(studio.getByRole('region',{name:'Canvas WebPage'})).toContainText('Черновик музея');
      snapshots.push({ project: await studio.getAttribute('data-library-session'), documentRevision: await studio.getByTestId('pilot-revision').textContent(), title: 'Музей', locator: JSON.parse(await studio.getByLabel('Ссылка на ревизию').inputValue()), digest: await studio.getByTestId('pilot-digest').textContent() });
      await studio.getByRole('button',{name:'К Workspace'}).click();
      if (i===0) {
        await page.route('**'+navigationRead,async route=>{
          if (route.request().postDataJSON().documentId !== target.documentId) return route.fallback();
          attempts.push(route.request().postData()!);
          if (attempts.length===1) return route.fulfill({status:503,json:{scope:WEB_PAGE_WORKSPACE_HTTP_SCOPE,error:'C_CAPACITY',outcome:'UNKNOWN_OUTCOME'}});
          await route.fallback();
        });
      }
      await libraryMain(page).getByRole('button',{name:'Продолжить проект Атлас'}).press('Enter');
      await expect(studio).toHaveAttribute('data-library-session',atlas!);
      if (i===0) {
        await expect(preview.getByRole('alert')).toContainText('Очередь чтения занята');
        await expect(preview.getByRole('button',{name:'Редактировать эту страницу'})).toBeDisabled();
        const retry=preview.getByRole('button',{name:'Повторить загрузку страницы'});
        await retry.focus();
        await expect(retry).toBeFocused();
        expect(await retry.evaluate(el=>el.matches(':focus-visible') && getComputedStyle(el).outlineStyle !== 'none')).toBe(true);
        expect(attempts).toHaveLength(1);
        await retry.press('Enter');
      }
      await expect(heading).toBeVisible();
      if (i===0) expect(attempts).toEqual([attempts[0],attempts[0]]);
      snapshots.push({project:atlas, locator:JSON.parse(attempts.at(-1)!), documentRevision:target.revisionId, digest:target.sha256, route:new URL(page.url()).hash});
      await expect(page).toHaveURL(/#\/routes$/);
    }
    await preview.getByRole('button',{name:'Редактировать эту страницу'}).press('Enter');
    await expect(studio.getByTestId('pilot-revision')).toHaveText(target.revisionId);
    expect(JSON.parse(await studio.getByLabel('Ссылка на ревизию').inputValue()).documentId).toBe(target.documentId);
    await expect(studio.getByTestId('pilot-digest')).toHaveText(target.sha256);
    await expect(studio.getByRole('region',{name:'Canvas WebPage'})).toContainText('Применённый текст атласа');
    await expect(studio.getByLabel(/^Основной текст/)).toHaveValue('Неприменённый текст атласа');
    expect(writes).toEqual([]);
    writeFileSync(info.outputPath('preview-retry.json'), JSON.stringify({snapshots,writes},null,2));
  } finally { await cleanup(children); }
});

test('Navigation focus ownership keeps the newly focused Studio launcher through the next two frames', async ({ page }, info) => {
  const children: Instance[] = [];
  try {
    const server = await start(children, [...adoptionFlags, '--safe-apply', '--ai-budget-fake']);
    await enter(page, server);
    await createAdopted(page, 'Атлас');
    await createAdopted(page, 'Музей');
    await openAdopted(page, 'Атлас').click();
    const view = visibleStudio(page);
    const added = page.waitForResponse(response => response.url().endsWith('/commands/add-web-page-document-v1'));
    await view.getByRole('button', { name: 'Добавить страницу' }).click();
    const target = (await (await added).json()).result.receipt.document;
    await edit(page, pageB, 'Применённый черновик Атласа');
    await view.getByLabel(/^Основной текст/).fill('Неприменённый черновик Атласа');
    await view.getByRole('button', { name: 'Структура сайта' }).click();
    await view.getByRole('listitem').filter({ has: page.locator('input[value="Вторая страница события"]') }).getByLabel('Slug').fill('routes');
    await view.getByRole('button', { name: 'Сохранить структуру' }).click();
    await expect(view.getByTestId('storage-status')).toHaveText('Структура сохранена');
    await view.getByRole('button', { name: 'Preview сайта', exact: true }).click();
    const preview = view.getByRole('region', { name: 'Preview сайта' });
    await preview.getByRole('link', { name: pageB, exact: true }).first().click();
    await expect(preview.locator('article').getByRole('heading', { name: pageB, exact: true })).toBeVisible();
    await expect(page).toHaveURL(/#\/routes$/);
    const atlasId = await view.getAttribute('data-library-session');
    const back = view.getByRole('button', { name: 'К Workspace' });
    await back.press('Enter');
    const museumButton = openAdopted(page, 'Музей');
    await expect(museumButton).toBeEnabled();
    await museumButton.press('Enter');
    await expect(view.getByRole('heading', { name: 'Музей', level: 1 })).toBeVisible();
    const museumId = await view.getAttribute('data-library-session');

    const writes: string[] = [];
    const proposals: string[] = [];
    const failures: { command: string; status: number }[] = [];
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (/\/commands\/(apply|create|add|save)-/.test(path)) writes.push(path);
      if (path.endsWith(HEADING_PROPOSAL_ROUTE)) proposals.push(path);
    });
    page.on('response', response => {
      const command = new URL(response.url()).pathname;
      if (response.status() === 503 && command.includes('/commands/')) failures.push({ command, status: 503 });
    });
    await page.evaluate(id => {
      const library = document.querySelector<HTMLElement>('.lib-frame')!;
      const trace = { events: [] as { type: string; label: string | null; key?: string }[], selectedBeforeFrame: false, afterTwoFrames: '' };
      Object.assign(window, { navigationFocusTrace: trace });
      for (const type of ['focusin', 'keydown', 'click']) document.addEventListener(type, event => {
        if (!(event.target instanceof HTMLElement)) return;
        const control = event.target.closest('button, input, [tabindex]');
        trace.events.push({ type, label: control?.getAttribute('aria-label') ?? control?.textContent?.trim() ?? null,
          ...(event instanceof KeyboardEvent ? { key: event.key } : {}) });
      }, true);
      const observer = new MutationObserver(() => {
        if (library.hidden) return;
        observer.disconnect();
        const choice = document.getElementById('resume-' + id);
        choice?.focus();
        trace.selectedBeforeFrame = document.activeElement === choice;
        requestAnimationFrame(() => requestAnimationFrame(() => {
          trace.afterTwoFrames = document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.tagName ?? '';
        }));
      });
      observer.observe(library, { attributes: true, attributeFilter: ['hidden'] });
    }, atlasId!);
    await back.press('Enter');
    const readTrace = () => page.evaluate(() => Reflect.get(window, 'navigationFocusTrace'));
    await expect.poll(async () => (await readTrace()).afterTwoFrames).not.toBe('');
    const initial = await readTrace();
    expect(initial.selectedBeforeFrame).toBe(true);
    await page.keyboard.press('Enter');
    await expect(view).toBeVisible();
    const entered = await view.getAttribute('data-library-session');
    await info.attach('navigation-focus-trace', { body: JSON.stringify({ ...(await readTrace()), atlasId, museumId,
      entered, route: new URL(page.url()).hash, writes, proposals, failures }, null, 2), contentType: 'application/json' });
    expect(initial.afterTwoFrames).toBe('Продолжить проект Атлас');
    expect(entered).toBe(atlasId);
    await expect(preview.locator('article').getByRole('heading', { name: pageB, exact: true })).toBeVisible();
    await expect(page).toHaveURL(/#\/routes$/);
    await preview.getByRole('button', { name: 'Редактировать эту страницу' }).press('Enter');
    const locator = JSON.parse(await view.getByLabel('Ссылка на ревизию').inputValue());
    expect(locator.documentId).toBe(target.documentId);
    expect(locator.revision.projectId).toBe(atlasId);
    await expect(view.getByTestId('pilot-revision')).toHaveText(target.revisionId);
    await expect(view.getByTestId('pilot-digest')).toHaveText(target.sha256);
    await expect(view.getByRole('region', { name: 'Canvas WebPage' })).toContainText('Применённый черновик Атласа');
    await expect(view.getByLabel(/^Основной текст/)).toHaveValue('Неприменённый черновик Атласа');
    expect(writes).toEqual([]);
    expect(proposals).toEqual([]);
    await budgetCounters(server.info.state, writes.length, info, 0);
    await info.attach('navigation-focus-result', { body: JSON.stringify({ projectId: entered, documentId: locator.documentId,
      revisionId: target.revisionId, sha256: target.sha256, previewRoute: '#/routes', writes: writes.length,
      proposals: proposals.length, failures }, null, 2), contentType: 'application/json' });
  } finally { await cleanup(children); }
});

test('Navigation focus ownership cancels obsolete returns and uses a visible fallback after closing Studio', async ({ page }, info) => {
  const children: Instance[] = [];
  try {
    const server = await start(children, adoptionFlags);
    await enter(page, server);
    await createAdopted(page, 'Индекс');
    await createAdopted(page, 'Галерея');
    const lib = libraryMain(page);
    const view = visibleStudio(page);
    const back = view.getByRole('button', { name: 'К Workspace' });
    const openIndex = openAdopted(page, 'Индекс');
    const resumeIndex = lib.getByRole('button', { name: 'Продолжить проект Индекс', exact: true });
    const openGallery = openAdopted(page, 'Галерея');
    const resumeGallery = lib.getByRole('button', { name: 'Продолжить проект Галерея', exact: true });
    const heading = (name: string) => view.getByRole('heading', { name, level: 1 });
    const writes: string[] = [];
    const readFailures: Promise<{ command: string; error: string | null }>[] = [];
    page.on('response', response => {
      const command = new URL(response.url()).pathname;
      if (response.status() === 503 && /\/commands\/(read|list)-/.test(command)) {
        readFailures.push(response.json().then(body => ({ command, error: body.error ?? null })).catch(() => ({ command, error: null })));
      }
    });
    page.on('request', request => {
      if (/\/commands\/(apply|create|add|save)-/.test(new URL(request.url()).pathname)) writes.push(request.url());
    });
    await lib.getByRole('navigation', { name: 'Рабочее пространство' }).getByRole('button', { name: 'Все проекты', exact: true }).press('Enter');
    await openIndex.click();
    await expect(heading('Индекс')).toBeVisible();
    await back.press('Enter');
    await expect(openIndex).toBeFocused();
    const indexLauncherId = await resumeIndex.getAttribute('id');
    await openGallery.click();
    await expect(heading('Галерея')).toBeVisible();

    async function chooseWhenLibraryAppears(choice: 'resume' | 'search' | 'settings') {
      await page.evaluate(({ choice, id }) => {
        const library = document.querySelector<HTMLElement>('.lib-frame')!;
        const observer = new MutationObserver(() => {
          if (library.hidden) return;
          observer.disconnect();
          if (choice === 'search') library.querySelector<HTMLInputElement>('input[type=search]')?.focus();
          if (choice === 'resume') document.getElementById(id!)?.click();
          if (choice === 'settings') {
            const item = [...library.querySelectorAll<HTMLButtonElement>('nav button')]
              .find(button => button.textContent?.trim() === 'Настройки');
            item?.focus();
            item?.click();
          }
        });
        observer.observe(library, { attributes: true, attributeFilter: ['hidden'] });
      }, { choice, id: indexLauncherId });
    }

    // Run two genuine invocations before React commits the workspace transition.
    await chooseWhenLibraryAppears('resume');
    await back.evaluate(button => { (button as HTMLButtonElement).click(); (button as HTMLButtonElement).click(); });
    await expect(heading('Индекс')).toBeFocused();
    await back.press('Enter');
    await expect(resumeIndex).toBeFocused();
    const search = lib.getByRole('searchbox', { name: 'Поиск проектов' });
    await search.fill('Галерея');
    await expect(openIndex).toHaveCount(0);
    await resumeIndex.press('Enter');
    await expect(heading('Индекс')).toBeVisible();
    await view.getByRole('button', { name: 'Закрыть Studio проекта' }).press('Enter');
    await expect(resumeIndex).toHaveCount(0);
    await expect(openIndex).toHaveCount(0);
    await expect(lib.getByRole('heading', { name: 'Все проекты', level: 1 })).toBeFocused();
    await expect(search).toHaveValue('Галерея');

    await expect(resumeGallery).toBeEnabled();
    await resumeGallery.press('Enter');
    await expect(heading('Галерея')).toBeVisible();
    await chooseWhenLibraryAppears('search');
    await back.press('Enter');
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(search).toBeFocused();
    await expect(search).toHaveValue('Галерея');

    await expect(resumeGallery).toBeEnabled();
    await resumeGallery.press('Enter');
    await expect(heading('Галерея')).toBeVisible();
    await chooseWhenLibraryAppears('settings');
    await back.press('Enter');
    await expect(lib.getByRole('heading', { name: 'Настройки', level: 1 })).toBeFocused();
    await expect(lib.getByRole('searchbox')).toHaveCount(0);
    expect(writes).toEqual([]);
    await info.attach('navigation-read-failures', { body: JSON.stringify(await Promise.all(readFailures)), contentType: 'application/json' });
  } finally { await cleanup(children); }
});

for (const transition of ['route', 'session', 'project'] as const) {
  test('Preview isolates a late read after changing ' + transition, async ({ page }) => {
    const children: Instance[] = [];
    let release = () => {};
    try {
      const server = await start(children);
      const { ids, docs } = await navigationSite(page, server, transition === 'project');
      await openSitePreview(page);
      const preview = page.getByRole('region', { name: 'Preview сайта' });
      const edit = preview.getByRole('button', { name: 'Редактировать эту страницу' });
      const retry = preview.getByRole('button', { name: 'Повторить загрузку страницы' });
      let blocking = true;
      let notify = () => {}, complete = () => {};
      const received = new Promise<void>(resolve => { notify = resolve; });
      const held = new Promise<void>(resolve => { release = resolve; });
      const delivered = new Promise<void>(resolve => { complete = resolve; });
      await page.route('**' + navigationRead, async route => {
        if (!blocking || route.request().postDataJSON().documentId !== ids[pageB]) return route.fallback();
        blocking = false;
        const response = await route.fetch();
        expect(response.status()).toBe(200);
        notify();
        await held;
        try {
          if (transition === 'route') await route.fulfill({response});
          else await route.fulfill({status:503,json:{scope:WEB_PAGE_WORKSPACE_HTTP_SCOPE,error:'C_CAPACITY'}});
        } finally { complete(); }
      });
      await preview.getByRole('link', {name:pageB,exact:true}).first().click();
      await received;
      await expect(edit).toBeDisabled();
      if (transition === 'project') {
        await page.getByRole('button',{name:'К Workspace',exact:true}).click();
        await docs.getByRole('button',{name:'Другой проект',exact:true}).click();
        await expect(page.getByRole('heading',{level:1,name:'Другой проект'})).toBeVisible();
        release();
        await delivered;
        const ref = JSON.parse(await page.getByLabel('Ссылка на ревизию').inputValue());
        expect(ref.documentId).toBe(ids.other);
        expect(ref.revision.projectId).toBe(ids.otherProject);
        await expect(page.getByText('Очередь чтения занята.',{exact:false})).toHaveCount(0);
        return;
      }
      if (transition === 'route') {
        await preview.getByRole('link', {name:pageC,exact:true}).first().click();
      } else {
        await page.getByText('Повторная авторизация',{exact:true}).click();
        await reauthorize(page,server);
        await expect(page.getByText('Сессия обновлена для владельца этой ревизии.')).toBeVisible();
      }
      const title = transition === 'route' ? pageC : pageB;
      const heading = preview.locator('article').getByRole('heading', {name:title,exact:true});
      await expect(heading).toBeVisible();
      release();
      await delivered;
      await expect(heading).toBeVisible();
      await expect(retry).toHaveCount(0);
      await edit.press('Enter');
      expect(JSON.parse(await page.getByLabel('Ссылка на ревизию').inputValue()).documentId).toBe(ids[title]);
    } finally { release(); await cleanup(children); }
  });
}

test('Preview distinguishes an expired session from unverified document bytes', async ({page}) => {
  const children: Instance[] = [];
  try {
    const server = await start(children);
    const { ids } = await navigationSite(page,server);
    await openSitePreview(page);
    const preview = page.getByRole('region',{name:'Preview сайта'});
    const edit = preview.getByRole('button',{name:'Редактировать эту страницу'});
    let attempts = 0;
    await page.route('**'+navigationRead,async route=>{
      if (route.request().postDataJSON().documentId !== ids[pageB]) return route.fallback();
      if (++attempts === 1) return route.fulfill({status:401,json:{scope:WEB_PAGE_WORKSPACE_HTTP_SCOPE,error:'C_SESSION'}});
      const response = await route.fetch();
      const envelope = await response.json();
      envelope.result.document.sha256 = '0'.repeat(64);
      await route.fulfill({response,json:envelope});
    });
    await preview.getByRole('link',{name:pageB,exact:true}).first().click();
    await expect(preview.getByRole('alert')).toContainText('Сессия истекла');
    await expect(edit).toBeDisabled();
    await page.getByText('Повторная авторизация',{exact:true}).click();
    await reauthorize(page,server);
    await expect(preview.getByRole('alert')).toContainText('Не удалось подтвердить содержимое');
    await expect(edit).toBeDisabled();
    await expect(preview.getByRole('button',{name:'Повторить загрузку страницы'})).toHaveCount(0);
    expect(attempts).toBe(2);
  } finally { await cleanup(children); }
});

for (const refused of [true,false]) {
  test('Workspace Create handles 503 '+(refused?'NOT_ADMITTED with retained title':'unknown with explicit reconciliation'), async ({page}) => {
    const children: Instance[] = [];
    try {
      await enter(page, await start(children,adoptionFlags));
      const library = libraryMain(page);
      const create = library.getByRole('button',{name:'Создать проект',exact:true}).first();
      const dialog = page.getByRole('dialog',{name:'Создать проект'});
      const title = 'Мастерская реставрации';
      let writes = 0;
      const endpoint = '/commands/create-web-page-project-v1';
      page.on('request', r=>{ if(r.url().endsWith(endpoint)) writes++; });
      await page.route('**'+endpoint,async route=>{
        if (!refused) expect((await route.fetch({maxRetries:0})).ok()).toBe(true);
        await route.fulfill({status:503,json:{scope:WEB_PAGE_WORKSPACE_HTTP_SCOPE,error:'C_CAPACITY',outcome:refused?'NOT_ADMITTED':'UNKNOWN_OUTCOME'}});
      },{times:1});
      await create.click();
      await dialog.getByLabel('Заголовок первой страницы').fill(title);
      await dialog.getByRole('button',{name:'Создать сайт'}).press('Enter');
      if (refused) {
        await expect(library.getByTestId('storage-status')).toContainText('Проект не создан');
        await create.press('Enter');
        await expect(dialog.getByLabel('Заголовок первой страницы')).toHaveValue(title);
        await expect(dialog.getByLabel('Заголовок первой страницы')).toBeFocused();
        await expect(dialog.getByRole('status')).toHaveCount(0);
        expect(writes).toBe(1);
        await dialog.getByRole('button',{name:'Создать сайт'}).press('Enter');
      } else {
        await expect(create).toBeDisabled();
        await library.getByRole('button',{name:'Проверить receipt'}).press('Enter');
        await expect(create).toBeEnabled();
      }
      await expect(openAdopted(page,title)).toHaveCount(1);
      expect(writes).toBe(refused?2:1);
    } finally { await cleanup(children); }
  });
}

test('Studio retries a historical first open after refusal and aborts the obsolete request', async ({page}) => {
  const children: Instance[] = [];
  try {
    await enter(page,await start(children,adoptionFlags));
    const creation = page.waitForResponse(r => r.url().endsWith('/commands/create-web-page-project-v1') && r.ok());
    await createAdopted(page,'Атлас');
    const revision = (await (await creation).json()).result.receipt.document.revisionId;
    await openAdopted(page,'Атлас').click();
    const studio = visibleStudio(page), lib = libraryMain(page);
    await expect(studio.getByTestId('pilot-revision')).not.toBeEmpty();
    const ref = await studio.getByLabel('Ссылка на ревизию').inputValue();
    const documentId = JSON.parse(ref).documentId;
    await edit(page,'Современный атлас');
    await studio.getByRole('button',{name:'Сохранить',exact:true}).click();
    await expect(studio.getByTestId('storage-status')).toHaveText('Сохранено');
    await studio.getByRole('button',{name:'Закрыть Studio проекта'}).click();
    await expect(lib.locator('.lib-mini')).toHaveCount(1);
    const late = await holdNavigationRead(page,documentId,false,JSON.parse(ref).revision.id);
    await lib.getByText('Открыть историческую ревизию',{exact:true}).click();
    await lib.getByLabel('Ссылка на ревизию').fill(ref);
    await lib.getByRole('button',{name:'Открыть ревизию',exact:true}).click();
    const obsolete = await late.dispatched;
    const aborted = page.waitForEvent('requestfailed', { predicate: request => request === obsolete });
    await studio.getByRole('button',{name:'В библиотеку'}).click();
    let refuse = true;
    await page.route('**'+navigationRead, async route => {
      if (refuse && late.matches(route.request())) {
        refuse = false;
        await route.fulfill({status:503});
      } else await route.fallback();
    });
    await lib.getByRole('button',{name:'Продолжить проект Историческая ревизия'}).click();
    const retry = studio.getByRole('button',{name:'Повторить открытие'});
    await expect(retry).toBeEnabled();
    expect((await aborted).failure()?.errorText).toBe('net::ERR_ABORTED');
    late.release();
    await expect(retry).toBeEnabled();
    await expect(studio.getByTestId('pilot-revision')).toHaveCount(0);
    await retry.press('Enter');
    await expect(studio.getByTestId('pilot-revision')).toHaveText(revision);
    await expect(studio.getByLabel('Ссылка на ревизию')).toHaveValue(ref);
  } finally { await cleanup(children); }
});

const studioListPath = '/commands/list-web-page-documents-v1';
function listBarrier() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

test('Workspace shares only the current pending background list across rapid Studio returns', async ({ page }, info) => {
  const children: Instance[] = [];
  const arrived = listBarrier(), deliver = listBarrier();
  const a = 'Атлас обновлений', b = 'Музей обновлений';
  try {
    const server = await start(children, [...adoptionFlags, '--safe-apply', '--ai-budget-fake']);
    await enter(page, server);
    await createAdopted(page, a);
    await createAdopted(page, b);
    const lib = libraryMain(page), studio = visibleStudio(page);
    const back = () => studio.getByRole('button', { name: 'К Workspace' }).press('Enter');
    const resume = (title: string) => lib.getByRole('button', { name: 'Продолжить проект ' + title, exact: true }).press('Enter');
    async function pin() {
      return {
        locator: JSON.parse(await studio.getByLabel('Ссылка на ревизию').inputValue()),
        revision: await studio.getByTestId('pilot-revision').textContent(),
        digest: await studio.getByTestId('pilot-digest').textContent(),
      };
    }
    await openAdopted(page, a).press('Enter');
    await expect(studio.getByTestId('pilot-revision')).not.toBeEmpty();
    const pinA = await pin();
    await edit(page, 'Применено в Атласе');
    await studio.getByLabel(/^Основной текст/).fill('Неприменённый текст Атласа');
    await back();
    await page.waitForLoadState('networkidle');
    await openAdopted(page, b).press('Enter');
    await expect(studio.getByTestId('pilot-revision')).not.toBeEmpty();
    const pinB = await pin();
    await edit(page, 'Применено в Музее');
    await studio.getByLabel(/^Основной текст/).fill('Неприменённый текст Музея');
    await page.waitForLoadState('networkidle');

    let lists = 0, writes = 0, proposals = 0;
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (/\/commands\/(apply|create|add|save)-/.test(path)) writes++;
      if (path === HEADING_PROPOSAL_ROUTE) proposals++;
    });
    const busy = { status: 503, json: { scope: WEB_PAGE_WORKSPACE_HTTP_SCOPE, error: 'C_CAPACITY', outcome: 'UNKNOWN_OUTCOME' } };
    let firstPending = true, refuseNext = false;
    await page.route('**' + studioListPath, async route => {
      lists++;
      if (lists === 1) {
        const reply = await route.fetch();
        expect(reply.status()).toBe(200);
        arrived.release();
        await deliver.ready;
        firstPending = false;
        await route.fulfill({ response: reply });
      } else if (firstPending || refuseNext) {
        refuseNext = false;
        await route.fulfill(busy);
      } else await route.continue();
    });
    await back();
    await arrived.ready;
    await resume(a);
    expect(await pin()).toEqual(pinA);
    await expect(studio.getByRole('region', { name: 'Canvas WebPage' })).toContainText('Применено в Атласе');
    await expect(studio.getByLabel(/^Основной текст/)).toHaveValue('Неприменённый текст Атласа');
    await back();
    await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    deliver.release();
    await page.waitForLoadState('networkidle');
    expect(lists).toBe(1);
    await expect(openAdopted(page, a)).toBeVisible();
    await expect(lib.getByRole('alert')).toHaveCount(0);

    await resume(b);
    expect(await pin()).toEqual(pinB);
    await expect(studio.getByRole('region', { name: 'Canvas WebPage' })).toContainText('Применено в Музее');
    await expect(studio.getByLabel(/^Основной текст/)).toHaveValue('Неприменённый текст Музея');
    refuseNext = true;
    await back();
    const retry = lib.getByRole('button', { name: 'Повторить', exact: true });
    await expect(retry).toBeVisible();
    expect(lists).toBe(2);
    await retry.press('Enter');
    await expect(openAdopted(page, a)).toBeVisible();
    expect(lists).toBe(3);
    expect(writes).toBe(0);
    expect(proposals).toBe(0);
    await budgetCounters(server.info.state, writes, info, 0);
    writeFileSync(info.outputPath('workspace-refresh.json'), JSON.stringify({ lists, writes, proposals }, null, 2));
  } finally { deliver.release(); await cleanup(children); }
});

for (const lateStatus of [200, 401]) test(`Workspace refresh after a Studio save rejects a prior list ending in ${lateStatus}`, async ({ page }, info) => {
  const children: Instance[] = [];
  const arrived = listBarrier(), deliver = listBarrier();
  const before = 'Проект до сохранения', after = 'Проект после сохранения';
  try {
    const server = await start(children, adoptionFlags);
    await enter(page, server);
    await createAdopted(page, before);
    const lib = libraryMain(page), studio = visibleStudio(page);
    const back = () => studio.getByRole('button', { name: 'К Workspace' }).press('Enter');
    await openAdopted(page, before).press('Enter');
    await expect(studio.getByTestId('pilot-revision')).not.toBeEmpty();
    const pin = await studio.getByTestId('pilot-revision').textContent();
    await page.waitForLoadState('networkidle');
    let lists = 0, writes = 0;
    page.on('request', request => { if (request.url().endsWith('/commands/save-web-page-v1')) writes++; });
    await page.route('**' + studioListPath, async route => {
      if (++lists !== 1) return route.continue();
      const reply = await route.fetch();
      expect(reply.status()).toBe(200);
      arrived.release();
      await deliver.ready;
      if (lateStatus === 401) {
        await route.fulfill({ status: 401, json: { scope: WEB_PAGE_WORKSPACE_HTTP_SCOPE, error: 'C_SESSION' } });
      } else await route.fulfill({ response: reply });
    });
    await back();
    await arrived.ready;
    await lib.getByRole('button', { name: 'Продолжить проект ' + before, exact: true }).press('Enter');
    await edit(page, after);
    await studio.getByRole('button', { name: 'Сохранить', exact: true }).press('Enter');
    await expect(studio.getByTestId('storage-status')).toHaveText('Сохранено');
    await expect(studio.getByTestId('pilot-revision')).not.toHaveText(pin!);
    await back();
    await expect(openAdopted(page, after)).toBeVisible();
    deliver.release();
    await page.waitForLoadState('networkidle');
    await expect(openAdopted(page, after)).toBeVisible();
    await expect(openAdopted(page, before)).toHaveCount(0);
    await expect(lib.getByText('Повторная авторизация', { exact: true })).toHaveCount(0);
    expect(lists).toBe(2);
    expect(writes).toBe(1);
    writeFileSync(info.outputPath('workspace-save-refresh.json'), JSON.stringify({ lists, writes, lateStatus }, null, 2));
  } finally { deliver.release(); await cleanup(children); }
});

for (const lateStatus of [200, 401]) for (const deliveryOrder of ['before next read', 'old first', 'fresh first']) {
  test(`Workspace Retry and Save discard stale ${lateStatus} · ${deliveryOrder}`, async ({ page }, info) => {
    const children: Instance[] = [];
    const stale = listBarrier(), deliverStale = listBarrier();
    const fresh = listBarrier(), deliverFresh = listBarrier();
    const before = 'Архив до сохранения', after = 'Архив после сохранения';
    const marker = 'x-zarya-list-delivery';
    try {
      const server = await start(children, [...adoptionFlags, '--safe-apply', '--ai-budget-fake']);
      await enter(page, server);
      await createAdopted(page, before);
      const library = page.locator('.lib-frame'), studio = visibleStudio(page);
      const retry = library.getByRole('button', { name: 'Повторить', exact: true });
      const back = () => studio.getByRole('button', { name: 'К Workspace' }).press('Enter');
      const resume = library.getByRole('button', { name: 'Продолжить проект ' + before, exact: true });
      await openAdopted(page, before).press('Enter');
      await expect(studio.getByTestId('pilot-revision')).not.toBeEmpty();
      const original = JSON.parse(await studio.getByLabel('Ссылка на ревизию').inputValue());
      await page.waitForLoadState('networkidle');
      let lists = 0, writes = 0, proposals = 0;
      page.on('request', request => {
        const path = new URL(request.url()).pathname;
        if (/\/commands\/(apply|create|add|save)-/.test(path)) writes++;
        if (path === HEADING_PROPOSAL_ROUTE) proposals++;
      });
      await page.route('**' + studioListPath, async route => {
        const call = ++lists;
        if (call === 1) return route.fulfill({
          status: 503, json: { scope: WEB_PAGE_WORKSPACE_HTTP_SCOPE, error: 'C_CAPACITY' },
        });
        if (call > 3) return route.continue();
        const reply = await route.fetch();
        expect(reply.status()).toBe(200);
        const parked = call === 2;
        (parked ? stale : fresh).release();
        await (parked ? deliverStale : deliverFresh).ready;
        const headers = { ...reply.headers(), [marker]: parked ? 'stale' : 'fresh' };
        if (parked && lateStatus === 401) {
          await route.fulfill({ status: 401, headers: { [marker]: 'stale' },
            json: { scope: WEB_PAGE_WORKSPACE_HTTP_SCOPE, error: 'C_SESSION' } });
        } else await route.fulfill({ response: reply, headers });
      });
      async function deliver(kind: 'stale' | 'fresh') {
        const delivered = page.waitForResponse(response => response.headers()[marker] === kind);
        (kind === 'stale' ? deliverStale : deliverFresh).release();
        const response = await delivered;
        expect(response.status()).toBe(kind === 'stale' ? lateStatus : 200);
        await response.finished();
        await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      }
      async function expectNoStaleEffect() {
        // The root stays mounted while Studio is active, so check the hidden
        // library before a later request can supersede an incorrectly applied reply.
        await expect(library.locator('.lib-project-open[aria-label="Открыть проект ' + before + '"]')).toHaveCount(0, { timeout: 500 });
        await expect(library.getByText('Повторная авторизация', { exact: true })).toHaveCount(0, { timeout: 500 });
      }
      await back();
      await expect(retry).toBeVisible();
      await retry.press('Enter');
      await stale.ready;
      await resume.press('Enter');
      await edit(page, after);
      const revision = studio.getByTestId('pilot-revision');
      const oldRevision = await revision.textContent();
      const oldDigest = await studio.getByTestId('pilot-digest').textContent();
      await studio.getByRole('button', { name: 'Сохранить', exact: true }).press('Enter');
      await expect(studio.getByTestId('storage-status')).toHaveText('Сохранено');
      await expect(revision).not.toHaveText(oldRevision!);
      await expect(studio.getByTestId('pilot-digest')).not.toHaveText(oldDigest!);
      const saved = await studio.getByLabel('Ссылка на ревизию').inputValue();
      expect(JSON.parse(saved)).toMatchObject({ documentId: original.documentId, revision: { projectId: original.revision.projectId } });
      const savedRevision = await revision.textContent();
      const savedDigest = await studio.getByTestId('pilot-digest').textContent();
      await edit(page, 'Сохранён локальный черновик');
      await studio.getByLabel(/^Основной текст/).fill('Неприменённый текст после Save');
      if (deliveryOrder === 'before next read') {
        await deliver('stale');
        await expectNoStaleEffect();
      }
      await back();
      await fresh.ready;
      if (deliveryOrder === 'old first') {
        await deliver('stale');
        await expectNoStaleEffect();
      }
      await deliver('fresh');
      await expect(openAdopted(page, after)).toBeVisible();
      if (deliveryOrder === 'fresh first') await deliver('stale');
      await expectNoStaleEffect();
      await expect(openAdopted(page, after)).toBeVisible();
      await resume.press('Enter');
      await expect(studio.getByLabel('Ссылка на ревизию')).toHaveValue(saved);
      await expect(revision).toHaveText(savedRevision!);
      await expect(studio.getByTestId('pilot-digest')).toHaveText(savedDigest!);
      await expect(studio.getByRole('region', { name: 'Canvas WebPage' })).toContainText('Сохранён локальный черновик');
      await expect(studio.getByLabel(/^Основной текст/)).toHaveValue('Неприменённый текст после Save');
      expect({ lists, writes, proposals }).toEqual({ lists: 3, writes: 1, proposals: 0 });
      await budgetCounters(server.info.state, writes, info, 0);
      writeFileSync(info.outputPath('workspace-retry-save.json'), JSON.stringify({ deliveryOrder, lateStatus, lists, writes, proposals }, null, 2));
    } finally { deliverStale.release(); deliverFresh.release(); await cleanup(children); }
  });
}

test('Workspace current Retry with an expired lease starts reauthorization and preserves the Studio pin', async ({ page }) => {
  const pilot = await expiredPilot(adoptionFlags);
  const title = 'Проект с истёкшей сессией списка';
  try {
    await enter(page, pilot.instance);
    await createAdopted(page, title);
    await openAdopted(page, title).press('Enter');
    const studio = visibleStudio(page), library = libraryMain(page);
    await expect(studio.getByTestId('pilot-revision')).not.toBeEmpty();
    const pin = await studio.getByLabel('Ссылка на ревизию').inputValue();
    const revision = await studio.getByTestId('pilot-revision').textContent();
    const digest = await studio.getByTestId('pilot-digest').textContent();
    await edit(page, 'Локальные правки в прежней сессии');
    await studio.getByLabel(/^Основной текст/).fill('Неприменённые правки в прежней сессии');
    await page.waitForLoadState('networkidle');
    let writes = 0;
    page.on('request', request => {
      if (/\/commands\/(apply|create|add|save)-/.test(request.url())) writes++;
    });
    await page.route('**' + studioListPath, route => route.fulfill({
      status: 503, json: { scope: WEB_PAGE_WORKSPACE_HTTP_SCOPE, error: 'C_CAPACITY' },
    }), { times: 1 });
    await studio.getByRole('button', { name: 'К Workspace' }).press('Enter');
    const retry = library.getByRole('button', { name: 'Повторить', exact: true });
    await expect(retry).toBeVisible();
    await pilot.expire();
    const denied = page.waitForResponse(response => response.url().endsWith(studioListPath));
    await retry.press('Enter');
    expect((await denied).status()).toBe(401);
    await library.getByText('Повторная авторизация', { exact: true }).press('Enter');
    await reauthorize(page, pilot.instance);
    await expect(openAdopted(page, title)).toBeVisible();
    await library.getByRole('button', { name: 'Продолжить проект ' + title, exact: true }).press('Enter');
    await expect(studio.getByLabel('Ссылка на ревизию')).toHaveValue(pin);
    await expect(studio.getByTestId('pilot-revision')).toHaveText(revision!);
    await expect(studio.getByTestId('pilot-digest')).toHaveText(digest!);
    await expect(studio.getByRole('region', { name: 'Canvas WebPage' })).toContainText('Локальные правки в прежней сессии');
    await expect(studio.getByLabel(/^Основной текст/)).toHaveValue('Неприменённые правки в прежней сессии');
    expect(writes).toBe(0);
  } finally { await pilot.close(); }
});

for (const lateStatus of [503, 200]) {
  test('Studio document list ignores a parked read ending in ' + lateStatus, async ({page,browser},info)=>{
    const children:Instance[]=[];
    const started=listBarrier(), release=listBarrier(), consumed=listBarrier();
    const marker = 'x-zarya-playwright-list';
    let readback: {status:number; truncated?:boolean; activeProjectId:string|null} | undefined;
    try {
      const server=await start(children,adoptionFlags);
      const setup=await browser.newPage();
      await enter(setup,server);
      await expect(libraryMain(setup).getByRole('heading', {name:'Пока нет проектов'})).toBeVisible();
      const seedResponse = setup.waitForResponse(r => r.url().endsWith(studioListPath) && r.status() === 200);
      await createAdopted(setup,'Архив маршрутов');
      const snapshot = await (await seedResponse).json();
      if(lateStatus===200) await createAdopted(setup,'Маршруты другого проекта');
      await openAdopted(setup,'Архив маршрутов').click();
      await expect(visibleStudio(setup).getByTestId('pilot-revision')).not.toBeEmpty();
      const locator=await visibleStudio(setup).getByLabel('Ссылка на ревизию').inputValue();
      const original=await visibleStudio(setup).getByTestId('pilot-revision').textContent();
      await setup.close();
      let reads=0, writes=0;
      page.on('request',r=>{if(/\/commands\/(create|save|add)-/.test(r.url()))writes++;});
      const refusal={status:503,json:{scope:WEB_PAGE_WORKSPACE_HTTP_SCOPE,error:'C_QUEUE',outcome:'UNKNOWN_OUTCOME'}};
      await page.exposeFunction('releaseParkedList', async () => {
        started.release();
        await release.ready;
      });
      await page.exposeFunction('ackParkedList', (result: NonNullable<typeof readback>) => {
        readback = result;
        consumed.release();
      });
      // Hold the completed browser response at the fetch boundary. Connection
      // timing and the six-second fetch timer cannot swallow the delayed reply.
      await page.addInitScript(probeHeader => {
        const fixture = window as unknown as {
          releaseParkedList: () => Promise<void>;
          ackParkedList: (result: {status:number; truncated?:boolean; activeProjectId:string|null}) => Promise<void>;
        };
        const fetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const wire = await fetch(input, init);
          if (wire.headers.get(probeHeader) !== 'parked') return wire;
          const body = await wire.text();
          await fixture.releaseParkedList();
          const response = new Response(body, {status:wire.status, headers:wire.headers});
          const json = response.json.bind(response);
          response.json = async () => {
            const payload = await json();
            await fixture.ackParkedList({
              status:response.status, truncated:payload.result?.truncated,
              activeProjectId:document.querySelector('[data-library-session]:not([hidden])')?.getAttribute('data-library-session') ?? null,
            });
            return payload;
          };
          return response;
        };
      },marker);
      await page.route('**'+studioListPath,async route=>{
        const order=++reads;
        if(order===1) return route.fulfill(refusal);
        if(order===2) {
          const headers = {[marker]:'parked'};
          return lateStatus===503 ? route.fulfill({...refusal,headers}) : route.fulfill({
            status:200, headers, json:{...snapshot,result:{...snapshot.result,truncated:true}},
          });
        }
        return route.continue();
      });
      await enter(page,server);
      const lib=libraryMain(page), studio=visibleStudio(page);
      await expect(lib.getByRole('alert')).toContainText('Не удалось загрузить библиотеку');
      await lib.getByRole('navigation',{name:'Рабочее пространство'}).getByRole('button',{name:'Мои проекты',exact:true}).click();
      await lib.getByText('Открыть историческую ревизию',{exact:true}).click();
      await lib.getByLabel('Ссылка на ревизию').fill(locator);
      await lib.getByRole('button',{name:'Открыть ревизию',exact:true}).press('Enter');
      await started.ready;
      await studio.getByRole('button',{name:/^(В библиотеку|К Workspace)$/}).press('Enter');
      await expect(openAdopted(page,'Архив маршрутов')).toBeVisible();
      await lib.getByRole('button',{name:'Продолжить проект Историческая ревизия'}).press('Enter');
      await expect(studio.getByTestId('pilot-revision')).toHaveText(original!);
      await edit(page,'Применённый черновик проверки');
      await studio.getByLabel(/^Основной текст/).fill('Неприменённый черновик проверки');
      const structure=studio.getByRole('button',{name:'Структура сайта',exact:true});
      await structure.press('Enter');
      const save=studio.getByRole('button',{name:'Сохранить структуру'});
      await expect(save).toBeEnabled();
      if(lateStatus===200){
        await studio.getByRole('button',{name:'К Workspace',exact:true}).press('Enter');
        await openAdopted(page,'Маршруты другого проекта').press('Enter');
        await expect(studio.getByTestId('pilot-revision')).not.toHaveText(original!);
        await expect(studio.getByTestId('pilot-revision')).not.toBeEmpty();
        await studio.getByRole('button',{name:'Структура сайта',exact:true}).press('Enter');
        await expect(studio.getByRole('textbox',{name:'Название',exact:true})).toHaveValue('Маршруты другого проекта');
        await expect(save).toBeEnabled();
      }
      const activeProjectId = await studio.getAttribute('data-library-session');
      const originalProjectId = JSON.parse(locator).revision.projectId;
      expect(activeProjectId).toBeTruthy();
      if (lateStatus===200) expect(activeProjectId).not.toBe(originalProjectId);
      else expect(activeProjectId).toBe(originalProjectId);
      release.release();
      await consumed.ready;
      expect(readback).toMatchObject({status:lateStatus,activeProjectId});
      if (lateStatus===200) expect(readback?.truncated).toBe(true);
      await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
      await expect(save).toBeEnabled();
      await expect(studio).toHaveAttribute('data-library-session',activeProjectId!);
      if(lateStatus===200){
        await expect(studio.getByRole('textbox',{name:'Название',exact:true})).toHaveValue('Маршруты другого проекта');
        await studio.getByRole('button',{name:'К Workspace',exact:true}).press('Enter');
        await lib.getByRole('button',{name:'Продолжить проект Историческая ревизия'}).press('Enter');
        await expect(studio.getByRole('textbox',{name:'Название',exact:true})).toHaveValue('Архив маршрутов');
        await expect(save).toBeEnabled();
      }
      const enabledBeforeReturn=await save.isEnabled();
      await studio.getByRole('button',{name:'К Workspace',exact:true}).press('Enter');
      await expect(openAdopted(page,'Архив маршрутов')).toBeVisible();
      await lib.getByRole('button',{name:'Продолжить проект Историческая ревизия'}).press('Enter');
      const enabledAfterReturn=await save.isEnabled();
      writeFileSync(info.outputPath('document-list.json'),JSON.stringify({reads,writes,lateStatus,readback,activeProjectId,originalProjectId,switchedProjectBeforeReply:lateStatus===200,enabledBeforeReturn,enabledAfterReturn},null,2));
      await evidence(page,info,'document-list-'+lateStatus);
      await expect(save).toBeEnabled();
      await studio.getByRole('button',{name:'Вернуться в Editor'}).press('Enter');
      await expect(studio.getByTestId('pilot-revision')).toHaveText(original!);
      await expect(studio.getByLabel('Ссылка на ревизию')).toHaveValue(locator);
      await expect(studio.getByLabel(/^Основной текст/)).toHaveValue('Неприменённый черновик проверки');
      await expect(studio.getByLabel(/^Заголовок/)).toHaveValue('Применённый черновик проверки');
      expect(writes).toBe(0);
    } finally {release.release();await cleanup(children);}
  });
}

test('Studio retries list errors without sharing drafts or relabelling a historical pin', async ({page,browser},info) => {
  const children:Instance[]=[];
  const retryStarted=listBarrier(), settleRetry=listBarrier();
  try {
    const server=await start(children,adoptionFlags);
    const setup=await browser.newPage();
    await enter(setup,server);
    await createAdopted(setup,'Каталог проверки');
    await createAdopted(setup,'Независимая Studio');
    await openAdopted(setup,'Каталог проверки').click();
    const builder=visibleStudio(setup);
    await expect(builder.getByTestId('pilot-revision')).not.toBeEmpty();
    const oldLocator=await builder.getByLabel('Ссылка на ревизию').inputValue();
    await edit(setup,'Каталог · актуальная версия');
    await builder.getByRole('button',{name:'Сохранить',exact:true}).press('Enter');
    await expect(builder.getByTestId('storage-status')).toHaveText('Сохранено');
    const currentLocator=await builder.getByLabel('Ссылка на ревизию').inputValue();
    expect(currentLocator).not.toBe(oldLocator);
    await setup.close();

    let calls=0, writes=0;
    const failures={status:503,json:{scope:WEB_PAGE_WORKSPACE_HTTP_SCOPE,error:'C_QUEUE',outcome:'UNKNOWN_OUTCOME'}};
    page.on('request',r=>{if(/\/commands\/(create|save|add)-/.test(r.url()))writes++;});
    await page.route('**'+studioListPath,async route=>{
      const order=++calls;
      if(order<=2) return route.fulfill(failures);
      if(order===3){
        retryStarted.release();
        await settleRetry.ready;
        return route.fulfill(failures);
      }
      return route.continue();
    });
    await enter(page,server);
    const lib=libraryMain(page), studio=visibleStudio(page);
    await expect(lib.getByRole('alert')).toContainText('Не удалось загрузить библиотеку');
    await lib.getByRole('navigation',{name:'Рабочее пространство'}).getByRole('button',{name:'Мои проекты',exact:true}).click();
    async function openLocator(value:string) {
      const field=lib.getByLabel('Ссылка на ревизию');
      if(!await field.isVisible()) await lib.getByText('Открыть историческую ревизию',{exact:true}).click();
      await field.fill(value);
      await lib.getByRole('button',{name:'Открыть ревизию',exact:true}).press('Enter');
      await expect(studio.getByLabel('Ссылка на ревизию')).toHaveValue(value);
    }
    await openLocator(currentLocator);
    await edit(page,'Локальный заголовок каталога');
    await studio.getByLabel(/^Основной текст/).fill('Локальный текст каталога');
    await studio.getByRole('button',{name:'Структура сайта',exact:true}).press('Enter');
    const save=studio.getByRole('button',{name:'Сохранить структуру'});
    const retry=studio.getByRole('button',{name:'Повторить чтение списка страниц'});
    const message=studio.getByRole('alert').filter({hasText:'Не удалось загрузить список страниц этой Studio.'});
    await expect(message).toBeVisible();
    await expect(save).toBeDisabled();
    await retry.press('Enter');
    await retryStarted.ready;
    await expect(studio.getByRole('status').filter({hasText:'Загружаем список страниц этой Studio'})).toBeVisible();
    await expect(retry).toHaveAttribute('aria-disabled','true');
    await expect(retry).toBeFocused();
    await expect(save).toBeDisabled();
    await evidence(page,info,'list-loading');
    settleRetry.release();
    await expect(message).toBeVisible();
    await expect(save).toBeDisabled();
    await expect(retry).toBeFocused();
    await evidence(page,info,'list-error-retry-focused');
    await page.keyboard.press('Enter');
    await expect(studio.getByText('Список страниц этой Studio загружен.',{exact:true})).toBeVisible();
    await expect(retry).toBeFocused();
    await expect(save).toBeEnabled();
    await expect(studio.getByRole('textbox',{name:'Название',exact:true})).toHaveValue('Каталог · актуальная версия');
    await expect(studio.getByRole('textbox',{name:'Название',exact:true})).toHaveCount(1);
    await evidence(page,info,'list-confirmed');

    await studio.getByRole('button',{name:'Вернуться в Editor'}).press('Enter');
    await expect(studio.getByLabel(/^Заголовок/)).toHaveValue('Локальный заголовок каталога');
    await expect(studio.getByLabel(/^Основной текст/)).toHaveValue('Локальный текст каталога');
    await studio.getByRole('button',{name:'К Workspace',exact:true}).press('Enter');
    await openAdopted(page,'Независимая Studio').press('Enter');
    await expect(studio.getByTestId('pilot-revision')).not.toBeEmpty();
    await edit(page,'Черновик соседнего проекта');
    await studio.getByRole('button',{name:'Структура сайта',exact:true}).press('Enter');
    await expect(studio.getByRole('textbox',{name:'Название',exact:true})).toHaveValue('Независимая Studio');
    await expect(studio.getByRole('textbox',{name:'Название',exact:true})).toHaveCount(1);

    await studio.getByRole('button',{name:'К Workspace',exact:true}).press('Enter');
    await lib.getByRole('button',{name:'Продолжить проект Историческая ревизия'}).press('Enter');
    await expect(studio.getByLabel('Ссылка на ревизию')).toHaveValue(currentLocator);
    await expect(studio.getByLabel(/^Основной текст/)).toHaveValue('Локальный текст каталога');
    await studio.getByRole('button',{name:'К Workspace',exact:true}).press('Enter');
    const historical=await browser.newPage();
    await enter(historical,server);
    await expect(openAdopted(historical,'Каталог · актуальная версия')).toBeVisible();
    const pastLib=libraryMain(historical), pastStudio=visibleStudio(historical);
    await pastLib.getByRole('navigation',{name:'Рабочее пространство'}).getByRole('button',{name:'Мои проекты',exact:true}).press('Enter');
    await pastLib.getByText('Открыть историческую ревизию',{exact:true}).click();
    await pastLib.getByLabel('Ссылка на ревизию').fill(oldLocator);
    await pastLib.getByRole('button',{name:'Открыть ревизию',exact:true}).press('Enter');
    await expect(pastStudio.getByLabel('Ссылка на ревизию')).toHaveValue(oldLocator);
    await pastStudio.getByRole('button',{name:'Структура сайта',exact:true}).press('Enter');
    await expect(pastStudio.getByText(/Список подтверждённых страниц неполный/)).toBeVisible();
    await expect(pastStudio.getByRole('button',{name:'Сохранить структуру'})).toBeDisabled();
    await pastStudio.getByRole('button',{name:'Вернуться в Editor'}).press('Enter');
    await expect(pastStudio.getByLabel('Ссылка на ревизию')).toHaveValue(oldLocator);
    await historical.close();
    expect(writes).toBe(0);
    writeFileSync(info.outputPath('document-list-retry.json'),JSON.stringify({calls,writes,repeat503:true,saveAfterConfirmation:true,focusPreserved:true,isolatedDrafts:true,historicalPinPreserved:true},null,2));
  } finally {settleRetry.release();await cleanup(children);}
});

const createRecoveryNotice = 'Название сохранено. Продолжите создание проекта';

async function createFocusSnapshot(page: Page) {
  return page.evaluate(() => {
    const element = document.activeElement;
    const style = element && getComputedStyle(element);
    return { tag:element?.tagName, label:element?.getAttribute('aria-label'), visible:element?.matches(':focus-visible'),
      outlineStyle:style?.outlineStyle, outlineWidth:style?.outlineWidth, outlineColor:style?.outlineColor };
  });
}
for (const width of [1440, 390, 320]) {
  for (const [theme, mode] of [['Светлая','light'],['Тёмная','dark'],['Системная','system']] as const) {
    test(`Create recovery focus after real 401 on ${width} px in ${mode}`, async ({page, browser}, info) => {
      await page.setViewportSize({width,height:900});
      await page.emulateMedia({reducedMotion:'reduce',colorScheme:mode==='system'?'dark':'light'});
      const pilot = await expiredPilot(adoptionFlags);
      try {
        await enter(page, pilot.instance);
        const library = libraryMain(page);
        await expect(library.getByRole('heading', {name:'Пока нет проектов'})).toBeVisible();
        await library.getByRole('combobox',{name:'Тема оболочки'}).selectOption({label:theme});
        const create = library.getByRole('button', {name:'Создать проект', exact:true}).first();
        const dialog = page.getByRole('dialog', {name:'Создать проект'});
        const title = dialog.getByLabel('Заголовок первой страницы');
        const text = '  Городская библиотека — осень · 😀  ';
        const endpoint = '/commands/' + recoveryCreate;
        const commands: string[] = [];
        page.on('request', request => {
          if (request.url().endsWith(endpoint)) commands.push(request.postData()!);
        });
        await create.press('Enter');
        await expect(title).toBeFocused();
        const initialFocus=await createFocusSnapshot(page);
        await title.fill(text);
        await pilot.expire();
        const first = page.waitForResponse(response => response.url().endsWith(endpoint));
        await dialog.getByRole('button', {name:'Создать сайт'}).press('Enter');
        const refusal = await first;
        expect(refusal.status()).toBe(401);
        expect(await refusal.json()).toMatchObject({error:'C_SESSION', outcome:'NOT_ADMITTED'});
        expect(commands).toHaveLength(1);
        await expect(create).toBeDisabled();

        const observer = await browser.newPage();
        await enter(observer, pilot.instance);
        await expect(libraryMain(observer).getByText('Пока нет проектов')).toBeVisible();
        await observer.close();

        const auth = library.getByText('Повторная авторизация', {exact:true});
        await expect(auth).toBeFocused();
        const authFocus=await createFocusSnapshot(page);
        await auth.press('Enter');
        await reauthorize(page, pilot.instance, 'foreignCode');
        await expect(library.getByText('Сессию для этого Workspace подтвердить не удалось.')).toBeVisible();
        await expect(create).toBeDisabled();
        await expect(dialog).not.toBeVisible();
        await expect(page.getByText(createRecoveryNotice,{exact:true})).toHaveCount(0);
        await pilot.expire(); // Issue a fresh one-use claim for a separate account tab.
        const foreign = await browser.newPage();
        await enter(foreign, pilot.instance, 'foreignCode');
        await libraryMain(foreign).getByRole('button', {name:'Создать проект', exact:true}).first().press('Enter');
        await expect(foreign.getByLabel('Заголовок первой страницы')).toHaveValue('');
        await foreign.close();
        const passwordFocus=[];
        for (let attempt=0; attempt<2; attempt++) {
          const refusedLogin=page.waitForResponse(r=>r.url().endsWith('/session/dev-password'));
          await submitPassword(page, 'Обновить сессию', 'synthetic-wrong-test-passphrase');
          expect((await refusedLogin).status()).toBe(401);
          await expect(library.getByRole('alert').filter({hasText:'Пароль не подошёл'})).toBeVisible();
          await expect(create).toBeDisabled();
          await expect(library.getByLabel('Пароль',{exact:true})).toBeFocused();
          passwordFocus.push(await createFocusSnapshot(page));
        }
        await reauthorize(page, pilot.instance);
        await expect(dialog).toBeVisible();
        await expect(title).toHaveValue(text);
        await expect(title).toBeFocused();
        await expect(title).toHaveAccessibleName('Заголовок первой страницы');
        await expect(title).toHaveAccessibleDescription(createRecoveryNotice);
        await expect(dialog.getByRole('status')).toHaveText(createRecoveryNotice);
        const focus=await createFocusSnapshot(page);
        expect(focus).toMatchObject({tag:'INPUT',visible:true,outlineStyle:'solid'});
        expect(parseFloat(focus.outlineWidth!)).toBeGreaterThanOrEqual(2);
        expect(focus.outlineColor).not.toBe('rgba(0, 0, 0, 0)');
        const modalFits=await dialog.evaluate(el=>{
          const active=document.activeElement as HTMLElement;
          const style=getComputedStyle(active);
          const outline=parseFloat(style.outlineWidth)+parseFloat(style.outlineOffset);
          const rect=active.getBoundingClientRect();
          const bounds=el.getBoundingClientRect();
          return el.scrollWidth<=el.clientWidth
            && rect.left-outline>=bounds.left && rect.right+outline<=bounds.right;
        });
        expect(modalFits).toBe(true);
        await expect(dialog.getByRole('button',{name:'Отмена',exact:true})).toBeEnabled();
        expect(commands).toHaveLength(1);
        const restored = await title.inputValue();
        writeFileSync(info.outputPath('create-draft-before-retry.json'), JSON.stringify({
          width, mode, initialFocus, authFocus, passwordFocus, focus, modalFits,
          status:refusal.status(), writes:commands.length, restored, expected:text, projectsAfterRefusal:0,
        }, null, 2));
        await evidence(page,info,'create-draft-after-reauth');
        const submit=dialog.getByRole('button',{name:'Создать сайт'});
        await page.keyboard.press('Tab');
        await expect(submit).toBeFocused();
        await page.keyboard.press('Shift+Tab');
        await expect(title).toBeFocused();
        expect(commands).toHaveLength(1);
        await page.keyboard.press('Tab');
        await page.keyboard.press('Enter');
        await expect(openAdopted(page,text.trim())).toHaveCount(1);
        await expect(library.getByRole('heading',{name:'Мои проекты'})).toBeFocused();
        const successFocus=await createFocusSnapshot(page);
        expect(commands).toHaveLength(2);
        expect(JSON.parse(commands[1]).idempotencyKey).not.toBe(JSON.parse(commands[0]).idempotencyKey);
        await create.press('Enter');
        await expect(title).toHaveValue('');
        expect(commands).toHaveLength(2);
        writeFileSync(info.outputPath('create-draft-result.json'), JSON.stringify({
          width, mode, successFocus, firstStatus:refusal.status(), writesBeforeExplicitRetry:1, totalWrites:commands.length,
          restored, projectsAfterRefusal:0, confirmedProjects:1, foreignFormEmpty:true,
          failedReauthAttempts:2, createDraftCleared:true,
        }, null, 2));
      } finally { await pilot.close(); }
    });
  }
}

test('Create draft survives authentication required by a background list read', async ({page}) => {
  const pilot = await expiredPilot(adoptionFlags);
  const started=listBarrier(), release=listBarrier();
  try {
    let writes=0;
    page.on('request', request=>{if(request.url().endsWith('/commands/'+recoveryCreate)) writes++;});
    await page.route('**'+studioListPath, async route=>{
      started.release();
      await release.ready;
      await route.continue();
    },{times:1});
    await enter(page,pilot.instance);
    await started.ready;
    const library=libraryMain(page);
    const dialog=page.getByRole('dialog',{name:'Создать проект'});
    await library.getByRole('button',{name:'Создать проект',exact:true}).first().press('Enter');
    const title=dialog.getByLabel('Заголовок первой страницы');
    await title.fill('Полевой архив · 😀');
    await pilot.expire();
    const denied=page.waitForResponse(r=>r.url().endsWith(studioListPath)&&r.status()===401);
    release.release();
    await denied;
    await expect(dialog).not.toBeVisible();
    await library.getByText('Повторная авторизация',{exact:true}).press('Enter');
    await reauthorize(page,pilot.instance);
    await expect(title).toHaveValue('Полевой архив · 😀');
    expect(writes).toBe(0);
  } finally {release.release();await pilot.close();}
});

test('Create draft retains unknown 401 until the original operation is reconciled', async ({page},info) => {
  const children:Instance[]=[];
  try {
    const server=await start(children,adoptionFlags);
    await enter(page,server);
    const library=libraryMain(page);
    await expect(library.getByRole('heading',{name:'Пока нет проектов'})).toBeVisible();
    const create=library.getByRole('button',{name:'Создать проект',exact:true}).first();
    const dialog=page.getByRole('dialog',{name:'Создать проект'});
    const name='Уцелевший проект';
    const writes:(string|null)[]=[];
    const command='/commands/'+recoveryCreate;
    const status='/status/'+recoveryCreate;
    page.on('request',request=>{if(request.url().endsWith(command)) writes.push(request.postData());});
    await page.route('**'+command,async route=>{
      const committed=await route.fetch({maxRetries:0});
      expect(committed.status()).toBe(200);
      expect((await committed.json()).result.kind).toBe('committed');
      await route.fulfill({status:401,json:{scope:WEB_PAGE_WORKSPACE_HTTP_SCOPE,error:'C_SESSION',outcome:'UNKNOWN_OUTCOME'}});
    },{times:1});
    await create.press('Enter');
    await dialog.getByLabel('Заголовок первой страницы').fill(name);
    await dialog.getByRole('button',{name:'Создать сайт'}).press('Enter');
    await library.getByText('Повторная авторизация',{exact:true}).press('Enter');
    await reauthorize(page,server);
    await expect(openAdopted(page,name)).toHaveCount(1);
    await expect(create).toBeDisabled();
    await expect(dialog).not.toBeVisible();
    await expect(page.getByText(createRecoveryNotice,{exact:true})).toHaveCount(0);
    const receipt=page.waitForResponse(r=>r.url().endsWith(status));
    await library.getByRole('button',{name:'Проверить receipt'}).press('Enter');
    const read=await receipt;
    expect(read.status()).toBe(200);
    expect(read.request().postData()).toBe(writes[0]);
    await expect(create).toBeEnabled();
    await create.press('Enter');
    await expect(dialog.getByLabel('Заголовок первой страницы')).toHaveValue('');
    expect(writes).toHaveLength(1);
    writeFileSync(info.outputPath('unknown-401.json'),JSON.stringify({
      admission:'UNKNOWN_OUTCOME', receiptStatus:read.status(), originalCommandReconciled:true,
      writes:writes.length, projects:1, createDraftCleared:true,
    },null,2));
  } finally {await cleanup(children);}
});

test('Create draft cancels explicitly and a commit leaves the other Studio draft intact', async ({page}) => {
  const children:Instance[]=[];
  try {
    const server=await start(children,adoptionFlags);
    await enter(page,server);
    await createAdopted(page,'Существующий сайт');
    await openAdopted(page,'Существующий сайт').press('Enter');
    const studio=visibleStudio(page);
    await expect(studio.getByTestId('pilot-revision')).not.toBeEmpty();
    await edit(page,'Локальный заголовок другого сайта');
    await studio.getByLabel(/^Основной текст/).fill('Неприменённый текст другого сайта');
    await studio.getByRole('button',{name:'К Workspace',exact:true}).press('Enter');
    const library=libraryMain(page);
    await expect(openAdopted(page,'Существующий сайт')).toBeFocused();
    const create=library.getByRole('button',{name:'Создать проект',exact:true}).first();
    const dialog=page.getByRole('dialog',{name:'Создать проект'});
    const title=dialog.getByLabel('Заголовок первой страницы');
    let writes=0;
    page.on('request',request=>{if(/\/commands\/(create|save|add)-/.test(request.url())) writes++;});
    await create.press('Enter');
    await title.fill('Название для отмены');
    await page.keyboard.press('Escape');
    await expect(dialog).not.toBeVisible();
    await expect(create).toBeFocused();
    expect(writes).toBe(0);
    await create.press('Enter');
    await expect(title).toHaveValue('');
    await title.fill('Второй сайт');
    await dialog.getByRole('button',{name:'Создать сайт'}).press('Enter');
    await expect(openAdopted(page,'Второй сайт')).toHaveCount(1);
    await create.press('Enter');
    await expect(title).toHaveValue('');
    await dialog.getByRole('button',{name:'Отмена',exact:true}).press('Enter');
    await library.getByRole('button',{name:'Продолжить проект Существующий сайт'}).press('Enter');
    await expect(studio.getByLabel(/^Заголовок/)).toHaveValue('Локальный заголовок другого сайта');
    await expect(studio.getByLabel(/^Основной текст/)).toHaveValue('Неприменённый текст другого сайта');
    expect(writes).toBe(1);
  } finally {await cleanup(children);}
});

for(const via of ['Escape','Отмена']) {
  test('Create recovery returns focus to the next valid launcher after '+via,async ({page},info)=>{
    const pilot=await expiredPilot(adoptionFlags);
    try {
      await page.setViewportSize({width:390,height:900});
      await enter(page,pilot.instance);
      const lib=libraryMain(page);
      await expect(lib.getByRole('heading',{name:'Пока нет проектов'})).toBeVisible();
      const launchers=lib.getByRole('button',{name:'Создать проект',exact:true});
      const header=launchers.first();
      const original=launchers.last();
      const dialog=page.getByRole('dialog',{name:'Создать проект'});
      const title=dialog.getByLabel('Заголовок первой страницы');
      let writes=0;
      page.on('request',req=>{if(req.url().endsWith('/commands/'+recoveryCreate)) writes++;});
      await original.press('Enter');
      await expect(title).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(original).toBeFocused();
      await original.press('Enter');
      await title.fill('Архив с отменой · 😀');
      await pilot.expire();
      const rejected=page.waitForResponse(r=>r.url().endsWith('/commands/'+recoveryCreate));
      await dialog.getByRole('button',{name:'Создать сайт'}).press('Enter');
      expect(await (await rejected).json()).toMatchObject({error:'C_SESSION',outcome:'NOT_ADMITTED'});
      // The next successful list read replaces the empty-state launcher with a card.
      const owner=await page.context().browser()!.newPage();
      await enter(owner,pilot.instance);
      await createAdopted(owner,'Независимый проект');
      await owner.close();
      await lib.getByText('Повторная авторизация',{exact:true}).press('Enter');
      await reauthorize(page,pilot.instance);
      await expect(title).toBeFocused();
      await expect(title).toHaveAccessibleDescription(createRecoveryNotice);
      await expect(launchers).toHaveCount(1);
      if(via==='Escape') await page.keyboard.press('Escape');
      else await dialog.getByRole('button',{name:'Отмена',exact:true}).press('Enter');
      await expect(dialog).not.toBeVisible();
      await expect(header).toBeFocused();
      const focus=await createFocusSnapshot(page);
      await header.press('Enter');
      await expect(title).toHaveValue('');
      await expect(dialog.getByRole('status')).toHaveCount(0);
      expect(writes).toBe(1);
      writeFileSync(info.outputPath('cancel-focus.json'),JSON.stringify({via,focus,writes},null,2));
    } finally {await pilot.close();}
  });
}

for (const authFirst of [false, true]) {
  test('Safe Apply recovers its expired operation via ' + (authFirst ? '401 then 410' : '410 then 401'), async ({ page }, info) => {
    test.setTimeout(125_000);
    const pilot = await expiredPilot([...adoptionFlags, '--safe-apply']);
    try {
      await enter(page, pilot.instance);
      const title = 'Заголовок до предложения', applied = 'Применённый текст · 😀', draft = 'Неприменённый текст · 🧭';
      await createAdopted(page, title);
      await openAdopted(page, title).click();
      const studio = visibleStudio(page);
      await edit(page, title, applied);
      const chat = await requestProposal(page);
      await chat.getByRole('button', { name: 'Принять предложение' }).click();
      const lost = await loseCommittedReceipt(page, HEADING_APPLY, chat.getByRole('button', { name: 'Применить и сохранить' }));
      await studio.getByRole('complementary', { name: 'Inspector WebPage' }).getByLabel(/^Основной текст/).fill(draft);
      const elapsed = await lost.waitForDeadline();
      const recoveryPath = pilotPath + '/recovery/' + HEADING_APPLY;
      const verify = studio.getByRole('button', { name: 'Сверить исходную операцию' });
      const recoveryRequests: Array<string | null> = [];
      page.on('request', request => {
        if (request.url().endsWith(recoveryPath)) recoveryRequests.push(request.postData());
      });
      if (!authFirst) await lost.check(410);
      await pilot.expire();
      if (authFirst) {
        await lost.check(401);
      } else {
        const denied = page.waitForResponse(response => response.url().endsWith(recoveryPath));
        await verify.click();
        expect((await denied).status()).toBe(401);
      }
      await studio.getByText('Повторная авторизация', { exact: true }).click();
      await reauthorize(page, pilot.instance);
      await expect(studio.getByText('Сессия обновлена для владельца этой ревизии.')).toBeVisible();
      if (authFirst) await lost.check(410);
      await expect(studio.getByTestId('storage-status')).toContainText('Срок проверки receipt истёк');
      await expect(studio.getByRole('button', { name: 'Сохранить', exact: true })).toBeDisabled();
      await expect(studio.getByRole('button', { name: 'AI Chat', exact: true })).toBeDisabled();
      await expect(studio.getByRole('button', { name: 'Повторить сохранение предложения' })).toHaveCount(0);
      await expect(studio.getByLabel(/^Основной текст/)).toHaveValue(draft);

      const verified = page.waitForResponse(response => response.url().endsWith(recoveryPath));
      await verify.press('Enter');
      const proof = await verified;
      expect(proof.status()).toBe(200);
      const { result } = await proof.json();
      expect(result).toMatchObject({
        kind: 'operation-recovered',
        operationStatus: 'COMMITTED',
        receipt: { revision: { id: lost.revision }, document: { documentId: lost.documentId } },
      });
      await expect(studio.getByRole('status').filter({ hasText: 'Исходная операция подтверждена' })).toBeFocused();
      await studio.getByRole('button', { name: 'К моим документам', exact: true }).click();
      const recovery = libraryMain(page).getByRole('region', { name: 'Правки после истечения receipt' });
      await recovery.locator('summary').click();
      const [entry] = JSON.parse(await recovery.getByLabel('Правки для ручного копирования').inputValue());
      expect(entry.applied.hero.body.text).toBe(applied);
      expect(entry.draft.hero.body).toBe(draft);
      await openAdopted(page, title + ' · программа').click();
      await expect(studio.getByTestId('pilot-revision')).toHaveText(result.receipt.document.revisionId);
      await expect(studio.getByTestId('pilot-digest')).toHaveText(result.receipt.document.sha256);
      expect(lost.commands).toHaveLength(1);
      expect(lost.checks).toEqual(authFirst ? [lost.commands[0], lost.commands[0]] : [lost.commands[0]]);
      expect(recoveryRequests).toEqual(authFirst ? [lost.commands[0]] : [lost.commands[0], lost.commands[0]]);
      writeFileSync(info.outputPath('ai-recovery.json'), JSON.stringify({
        authFirst, elapsed, writes: lost.commands.length, statuses: lost.checks.length,
        readOnlyProofs: recoveryRequests.length, document: lost.documentId, revision: lost.revision, applied, draft,
      }, null, 2));
    } finally { await pilot.close(); }
  });
}

async function budgetCounters(state: string, documentWrites: number, info: TestInfo, successful = 1) {
  const usage = new DatabaseSync(join(dirname(state), 'ai-budget.sqlite'), { readOnly: true });
  const evidenceDb = new DatabaseSync(join(dirname(state), 'ai-fake-evidence.sqlite'), { readOnly: true });
  try {
    const metrics = {
      ...usage.prepare(`SELECT
        (SELECT count(*) FROM events WHERE kind='RESERVED') AS reservations,
        (SELECT count(*) FROM events WHERE kind='SETTLED') AS debits,
        (SELECT cap FROM policy)-coalesce(sum(coalesce(charged,reserved)),0) AS remaining,
        group_concat(state) AS states FROM attempts`).get(),
      providerCalls: evidenceDb.prepare('SELECT count(*) AS n FROM usage').get()?.n,
      documentWrites,
    };
    await info.attach('ai-budget-counters', { body: JSON.stringify(metrics), contentType: 'application/json' });
    expect(metrics).toEqual({ providerCalls: successful, reservations: successful, debits: successful,
      remaining: 10 - successful * 3, states: successful ? Array(successful).fill('SETTLED').join(',') : null, documentWrites });
  } finally { evidenceDb.close(); usage.close(); }
}

test('AI Budget recovers a lost browser reply after restart, scoped to the original project and without writes', async ({ page, browser }, info) => {
  const children: Instance[] = [];
  const flags = [...safeFlags, '--ai-budget-fake'];
  try {
    let pilot = await start(children, flags);
    const owner = await apiLogin(pilot);
    const otherOwner = await apiLogin(pilot, 'foreign');
    const payload = readFileSync(new URL('../../tests/fixtures/web-page/event.valid.json', import.meta.url), 'utf8');
    const unrelated = await apiCommand(pilot, pilotPath + '/commands/create-web-page-project-v1', WEB_PAGE_WORKSPACE_COMMAND_VERSION,
      owner, { dtoVersion: WEB_PAGE_WORKSPACE_COMMAND_VERSION, idempotencyKey: crypto.randomUUID(), payload });
    expect(unrelated.status).toBe(200);
    const unrelatedReceipt = (await unrelated.json()).result.receipt;
    await enter(page, pilot);
    await libraryCreate(page, 'Синтетический бюджетный проект');
    await openLibraryProject(page, 'Синтетический бюджетный проект');
    const revision = await page.getByTestId('pilot-revision').textContent();
    const digest = await page.getByTestId('pilot-digest').textContent();
    await edit(page, 'Черновик без записи');
    const inspector = page.getByRole('complementary', { name: 'Inspector WebPage' });
    await inspector.getByLabel(/^Заголовок/).fill('Неприменённый ввод');
    const writes: string[] = [];
    let proposals = 0;
    page.on('request', request => {
      if (/\/commands\/(?:apply|save|create|add|write|update)-/.test(request.url())) writes.push(request.url());
      if (request.url().endsWith(HEADING_PROPOSAL_ROUTE)) proposals++;
    });
    let wireInput: Record<string, unknown> | undefined;
    let realResponse: { pin: { projectRevision: { projectId: string }; documentId: string }; ticket: string } | undefined;
    await page.route('**/proposals/hero-heading-v1', async route => {
      wireInput = route.request().postDataJSON();
      const completed = await route.fetch();
      expect(completed.status()).toBe(200);
      realResponse = (await completed.json()).result;
      await route.abort('failed');
    }, { times: 1 });

    const button = page.getByRole('button', { name: 'AI Chat', exact: true });
    const chat = page.getByRole('dialog', { name: 'AI Chat' });
    const submit = chat.getByRole('button', { name: 'Получить предложение' });
    await button.press('Enter');
    await expect(chat.getByLabel('Запрос')).toBeFocused();
    await chat.getByRole('button', { name: 'Использовать пример' }).click();
    await expect(submit).toBeEnabled();
    await submit.click();
    await expect(chat.getByRole('status')).toContainText('Исход запроса уточняется');
    await expect(submit).toHaveAttribute('aria-disabled', 'true');
    await expect(chat.getByRole('region', { name: 'Предложение' })).toHaveCount(0);
    expect(proposals).toBe(1);
    expect(realResponse?.ticket).toBeTruthy();
    expect(wireInput?.profile).toBe(HEADING_BUDGET_PROFILE);
    const operationId = wireInput?.operationId;
    const projectId = realResponse!.pin.projectRevision.projectId;
    const lookup = (handle: string, project: string, confirmUnregistered?: true) =>
      apiCommand(pilot, HEADING_BUDGET_STATUS_ROUTE, HEADING_BUDGET_STATUS_PROFILE,
        handle, { profile: HEADING_BUDGET_STATUS_PROFILE, projectId: project, operationId, confirmUnregistered });

    const read = await lookup(owner, projectId);
    expect(read.status).toBe(200);
    expect((await read.json()).result).toEqual({ state: 'SETTLED', units: 3 });
    expect((await lookup(otherOwner, projectId)).status).toBe(403);
    expect((await lookup(otherOwner, projectId, true)).status).toBe(403);
    const revoked = await apiLogin(pilot);
    expect((await fetch(pilot.info.url + pilotPath + '/session/logout', {
      method: 'POST', headers: { Origin: pilot.info.url, Authorization: 'Bearer ' + revoked },
    })).status).toBe(200);
    expect((await lookup(revoked, projectId)).status).toBe(401);
    expect((await lookup(revoked, projectId, true)).status).toBe(401);
    const unrelatedRead = await lookup(owner, unrelatedReceipt.revision.projectId);
    expect(unrelatedRead.status).toBe(200);
    expect((await unrelatedRead.json()).result).toEqual({ state: 'NONE' });
    const unrelatedCheck = await lookup(owner, unrelatedReceipt.revision.projectId, true);
    expect(unrelatedCheck.status).toBe(200);
    expect((await unrelatedCheck.json()).result).toEqual({ state: 'NONE' });
    expect((await apiCommand(pilot, HEADING_PROPOSAL_ROUTE, HEADING_PROPOSAL_PROFILE, owner, {
      ...wireInput, profile: HEADING_PROPOSAL_PROFILE,
    })).status).toBe(422);
    const repeated = await apiCommand(pilot, HEADING_PROPOSAL_ROUTE, HEADING_BUDGET_PROFILE, owner, wireInput);
    expect(repeated.status).toBe(503);
    expect((await repeated.json()).result).toEqual({ kind: 'rejected', code: 'AI_STATUS_REQUIRED' });

    const statusButton = chat.getByRole('button', { name: 'Проверить статус' });
    await statusButton.press('Enter');
    await expect(chat.getByRole('status')).toContainText('Расход подтверждён. Текст предложения недоступен.');
    await expect(chat.getByLabel('Запрос')).toBeFocused();
    await expect(chat.getByRole('button', { name: /Принять предложение|Применить и сохранить/ })).toHaveCount(0);
    await evidence(page, info, 'ai-budget-confirmed-unavailable');
    await page.keyboard.press('Escape');
    await expect(button).toBeFocused();
    await expect(inspector.getByLabel(/^Заголовок/)).toHaveValue('Неприменённый ввод');
    await expect(page.getByTestId('pilot-revision')).toHaveText(revision!);
    await expect(page.getByTestId('pilot-digest')).toHaveText(digest!);
    expect(writes).toHaveLength(0);

    const state = pilot.info.state;
    await pilot.close();
    pilot = await start(children, [...flags, '--resume', state]);
    const fresh = await browser.newPage();
    try {
      fresh.on('request', request => {
        if (request.url().endsWith(HEADING_PROPOSAL_ROUTE)) proposals++;
        if (/\/commands\/(?:apply|save|create|add|write|update)-/.test(request.url())) writes.push(request.url());
      });
      await enter(fresh, pilot);
      await openLibraryProject(fresh, 'Синтетический бюджетный проект');
      await expect(fresh.getByTestId('pilot-revision')).toHaveText(revision!);
      await expect(fresh.getByTestId('pilot-digest')).toHaveText(digest!);
      await fresh.getByRole('button', { name: 'AI Chat', exact: true }).click();
      const restored = fresh.getByRole('dialog', { name: 'AI Chat' });
      await expect(restored.getByRole('status')).toContainText('Расход подтверждён. Текст предложения недоступен.');
      await expect(restored.getByRole('region', { name: 'Предложение' })).toHaveCount(0);
      expect(proposals).toBe(1);
      expect(writes).toHaveLength(0);
      await budgetCounters(state, writes.length, info);
    } finally { await fresh.close(); }
  } finally { await cleanup(children); }
});

test('AI Budget Safe Apply preserves both project drafts and writes only on explicit approval', async ({ page }, info) => {
  const children: Instance[] = [];
  try {
    const pilot = await start(children, [...adoptionFlags, '--safe-apply', '--ai-budget-fake']);
    await enter(page, pilot);
    await createAdopted(page, 'Проект A для проверки бюджета');
    await createAdopted(page, 'Проект B для проверки бюджета');
    await openAdopted(page, 'Проект A для проверки бюджета').click();
    const studio = visibleStudio(page);
    await edit(page, 'Черновик A');
    await studio.getByRole('button', { name: 'К Workspace' }).click();
    await openAdopted(page, 'Проект B для проверки бюджета').click();
    await edit(page, 'Проект B для проверки бюджета', 'Несохранённое описание B');
    const before = await studio.getByTestId('pilot-revision').textContent();
    let writes = 0;
    page.on('request', request => {
      if (/\/commands\/(?:apply|save|create|add|write|update)-/.test(request.url())) writes++;
    });
    await studio.getByRole('button', { name: 'AI Chat', exact: true }).click();
    const chat = page.getByRole('dialog', { name: 'AI Chat' });
    await chat.getByRole('button', { name: 'Использовать пример' }).click();
    await chat.getByRole('button', { name: 'Получить предложение' }).click();
    await expect(chat.getByRole('region', { name: 'Предложение' })).toBeVisible();
    await expect(studio.getByTestId('pilot-revision')).toHaveText(before!);
    expect(writes).toBe(0);
    await chat.getByRole('button', { name: 'Принять предложение' }).click();
    expect(writes).toBe(0);
    await chat.getByRole('button', { name: 'Применить и сохранить' }).click();
    await expect(studio.getByTestId('storage-status')).toContainText('Заголовок AI сохранён. Остальные правки остались в этой вкладке.');
    await expect(studio.getByTestId('pilot-revision')).not.toHaveText(before!);
    await expect(studio.getByRole('complementary', { name: 'Inspector WebPage' }).getByLabel(/^Основной текст/))
      .toHaveValue('Несохранённое описание B');
    await studio.getByRole('button', { name: 'К Workspace' }).click();
    await openAdopted(page, 'Проект A для проверки бюджета').click();
    await expect(studio.getByRole('complementary', { name: 'Inspector WebPage' }).getByLabel(/^Заголовок/))
      .toHaveValue('Черновик A');
    expect(writes).toBe(1);
    await budgetCounters(pilot.info.state, writes, info);
  } finally { await cleanup(children); }
});

test('AI Budget fast Enter repeat preserves the original intent and displays the server quote and charge', async ({ page }, info) => {
  const children: Instance[] = [];
  try {
    const pilot = await start(children, [...safeFlags, '--ai-budget-fake']);
    await enter(page, pilot);
    await libraryCreate(page, 'Синтетическая проверка Enter');
    await openLibraryProject(page, 'Синтетическая проверка Enter');
    const requests: Request[] = [];
    let writes = 0;
    page.on('request', request => {
      if (request.url().endsWith(HEADING_PROPOSAL_ROUTE)) requests.push(request);
      if (/\/commands\/(?:apply|save|create|add|write|update)-/.test(request.url())) writes++;
    });
    await page.getByRole('button', { name: 'AI Chat', exact: true }).press('Enter');
    const chat = page.getByRole('dialog', { name: 'AI Chat' });
    await chat.getByRole('button', { name: 'Использовать пример' }).click();
    const submit = chat.getByRole('button', { name: 'Получить предложение' });
    await expect(submit).toBeEnabled();
    await submit.focus();
    await page.evaluate(() => {
      const times: number[] = [];
      const proposalsBeforeKey: boolean[] = [];
      window.addEventListener('keydown', event => {
        if (event.key !== 'Enter') return;
        times.push(event.timeStamp);
        proposalsBeforeKey.push(Boolean(document.querySelector('[aria-label="Предложение"]')));
      });
      Object.assign(window, { budgetFixtureKeys: { times, proposalsBeforeKey } });
    });
    const before = await chat.innerText();
    await page.keyboard.press('Enter');
    await Promise.all([page.waitForTimeout(220), expect(chat.getByRole('region', { name: 'Предложение' })).toBeVisible()]);
    await page.keyboard.press('Enter');
    await expect(chat.getByRole('region', { name: 'Предложение' })).toBeVisible();
    const observed = await page.evaluate(() => (window as Window & {
      budgetFixtureKeys?: { times: number[]; proposalsBeforeKey: boolean[] };
    }).budgetFixtureKeys ?? { times: [], proposalsBeforeKey: [] });
    const keys = observed.times;
    const firstWasVisible = observed.proposalsBeforeKey[1];
    const after = await chat.innerText();
    await info.attach('keyboard-and-budget', { body: JSON.stringify({
      intervalMs: keys[1] - keys[0], firstWasVisible, requests: requests.length,
      distinctIds: new Set(requests.map(request => request.postDataJSON().operationId)).size, writes, before, after,
    }), contentType: 'application/json' });
    await evidence(page, info, 'ai-budget-fast-enter');
    await budgetCounters(pilot.info.state, writes, info);
    expect(firstWasVisible).toBe(true);
    expect(keys[1] - keys[0]).toBeGreaterThanOrEqual(220);
    expect(requests).toHaveLength(1);
    expect(writes).toBe(0);
    expect(before).toContain('Необходимый резерв: 6 тест. ед.');
    expect(after).toContain('Списано: 3 тест. ед.');
    expect(after).toContain('Версия страницы прежняя.');
    await expect(submit).toBeFocused();
    await expect(submit).toHaveAttribute('aria-disabled', 'true');

    // Repeat the same submit even without native button activation.
    await submit.evaluate(element => (element as HTMLButtonElement).form!.requestSubmit());
    await expect(chat.getByRole('region', { name: 'Предложение' })).toBeVisible();
    expect(requests).toHaveLength(1);
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'AI Chat', exact: true }).press('Enter');
    await expect(chat.getByRole('status')).toContainText('Расход подтверждён. Текст предложения недоступен.');
    await expect(submit).toBeDisabled();
    expect(requests).toHaveLength(1);
    const prepare = chat.getByRole('button', { name: 'Подготовить новый запрос' });
    await prepare.press('Enter');
    await expect(chat.getByLabel('Запрос')).toBeFocused();
    await expect(chat.getByRole('region', { name: 'Предложение' })).toHaveCount(0);
    expect(requests).toHaveLength(1);
    // Reopening the dialog clears its draft prompt. Preparing the intent still sends nothing.
    await chat.getByRole('button', { name: 'Использовать пример' }).click();
    expect(requests).toHaveLength(1);
    await submit.click();
    await expect(chat.getByRole('region', { name: 'Предложение' })).toBeVisible();
    await expect(chat).toContainText('Резерв сейчас недоступен.');
    expect(requests).toHaveLength(2);
    expect(new Set(requests.map(request => request.postDataJSON().operationId)).size).toBe(2);
    expect(writes).toBe(0);
    await budgetCounters(pilot.info.state, writes, info, 2);
  } finally { await cleanup(children); }
});

test('AI Budget slow result, keyboard auto-repeat and actual double-click never reissue the same intent', async ({ page }, info) => {
  const children: Instance[] = [];
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  try {
    const pilot = await start(children, [...safeFlags, '--ai-budget-fake']);
    await enter(page, pilot);
    await libraryCreate(page, 'Синтетическая проверка жестов');
    await openLibraryProject(page, 'Синтетическая проверка жестов');
    const requests: Request[] = [];
    let writes = 0;
    page.on('request', request => {
      if (request.url().endsWith(HEADING_PROPOSAL_ROUTE)) requests.push(request);
      if (/\/commands\/(?:apply|save|create|add|write|update)-/.test(request.url())) writes++;
    });
    let accepted!: () => void;
    const arrived = new Promise<void>(resolve => { accepted = resolve; });
    await page.route('**/proposals/hero-heading-v1', async route => {
      const completed = await route.fetch({ maxRetries: 0 });
      expect(completed.status()).toBe(200);
      accepted();
      await barrier;
      await route.fulfill({ response: completed });
    }, { times: 1 });
    await page.getByRole('button', { name: 'AI Chat', exact: true }).press('Enter');
    const chat = page.getByRole('dialog', { name: 'AI Chat' });
    await chat.getByRole('button', { name: 'Использовать пример' }).click();
    const submit = chat.getByRole('button', { name: 'Получить предложение' });
    await expect(submit).toBeEnabled();
    await submit.focus();
    await page.evaluate(() => {
      const repeated: boolean[] = [];
      document.addEventListener('keydown', event => { if (event.key === 'Enter') repeated.push(event.repeat); });
      Object.assign(window, { budgetFixtureRepeatedKeys: repeated });
    });
    const bounds = (await submit.boundingBox())!;
    const doubleClick = () => page.mouse.dblclick(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2, { delay: 35 });
    await page.keyboard.down('Enter');
    await arrived;
    await expect(chat.getByRole('status')).toContainText('резервируем до 6 тест. ед.');
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    expect(requests).toHaveLength(1);
    await doubleClick();
    expect(requests).toHaveLength(1);
    release();
    await expect(chat.getByRole('region', { name: 'Предложение' })).toBeVisible();
    // The disabled submit remains at the same target after the result.
    await doubleClick();
    expect(requests).toHaveLength(1);
    await submit.focus();
    await page.keyboard.press('Space');
    expect(requests).toHaveLength(1);
    await page.keyboard.down('Enter');
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    await expect(submit).toHaveAttribute('aria-disabled', 'true');
    const repeats = await page.evaluate(() => (window as Window & { budgetFixtureRepeatedKeys?: boolean[] }).budgetFixtureRepeatedKeys ?? []);
    expect(repeats.filter(Boolean)).toHaveLength(2);
    await expect(chat.getByRole('region', { name: 'Предложение' })).toHaveCount(1);
    expect(requests).toHaveLength(1);
    expect(writes).toBe(0);
    await budgetCounters(pilot.info.state, writes, info);
  } finally { release(); await cleanup(children); }
});

test('AI Budget status shows a scoped held reserve and a verified no-charge release without dispatch or writes', async ({ page }, info) => {
  const children: Instance[] = [];
  try {
    const pilot = await start(children, [...safeFlags, '--ai-budget-fake']);
    await enter(page, pilot);
    const creating = page.waitForResponse(response => response.url().endsWith('/commands/create-web-page-project-v1') && response.ok());
    await libraryCreate(page, 'Синтетический резерв');
    const created = (await (await creating).json()).result.receipt;
    await openLibraryProject(page, 'Синтетический резерв');
    const operationId = crypto.randomUUID();
    const state = JSON.parse(readFileSync(pilot.info.state, 'utf8'));
    const ledgerFile = new DatabaseSync(join(dirname(pilot.info.state), 'ai-budget.sqlite'), { readOnly: true });
    const policy = ledgerFile.prepare('SELECT cap,reserve FROM policy').get() as { cap: number; reserve: number };
    ledgerFile.close();
    const ledger = new UsageLedger(dirname(pilot.info.state), { ...policy, id: state.aiBudget }, false);
    try {
      // The fixture creates a trusted local outcome without calling any provider.
      const admission = ledger.reserve({ account: 'a'.repeat(32), projectId: created.revision.projectId,
        operationId, digest: created.document.sha256 });
      if (admission.kind !== 'admitted') throw Error('Expected fixture admission');
      expect(ledger.claim(admission.attempt)).toBe(true);
      ledger.unknown(admission.attempt);
      let proposals = 0, writes = 0;
      page.on('request', request => {
        if (request.url().endsWith(HEADING_PROPOSAL_ROUTE)) proposals++;
        if (/\/commands\/(?:apply|save|create|add|write|update)-/.test(request.url())) writes++;
      });
      const open = page.getByRole('button', { name: 'AI Chat', exact: true });
      const chat = page.getByRole('dialog', { name: 'AI Chat' });
      await open.press('Enter');
      await expect(chat.getByRole('status')).toContainText('Удерживается резерв: 6 тест. ед.');
      await expect(chat).toContainText('Доступность уточняется.');
      const submit = chat.getByRole('button', { name: 'Получить предложение' });
      await expect(submit).toBeDisabled();
      expect(ledger.settle(admission.attempt, { ...admission.attempt, units: 0 })).toBe(true);
      await chat.getByRole('button', { name: 'Проверить статус' }).press('Enter');
      await expect(chat.getByRole('status')).toContainText('Подтверждено отсутствие расхода. Резерв освобождён.');
      await expect(chat).toContainText('Резерв доступен.');
      await expect(chat.getByLabel('Запрос')).toBeFocused();
      await expect(chat.getByRole('region', { name: 'Предложение' })).toHaveCount(0);
      await expect(chat.getByRole('button', { name: 'Подготовить новый запрос' })).toBeVisible();
      await expect(page.getByTestId('pilot-revision')).toHaveText(created.document.revisionId);
      expect(proposals).toBe(0);
      expect(writes).toBe(0);
      await evidence(page, info, 'ai-budget-zero-charge');
    } finally { ledger.close(); }
  } finally { await cleanup(children); }
});

for (const width of [1440, 390, 320]) {
  for (const [theme, mode] of [['Светлая', 'light'], ['Тёмная', 'dark'], ['Системная', 'system']] as const) {
    test(`AI Budget quote, result and visible focus at ${width}px in ${mode}`, async ({ page }, info) => {
      const children: Instance[] = [];
      try {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
        const pilot = await start(children, [...adoptionFlags, '--safe-apply', '--ai-budget-fake']);
        await enter(page, pilot);
        await libraryMain(page).getByRole('combobox', { name: 'Тема оболочки' }).selectOption({ label: theme });
        const project = 'Синтетический проект темы';
        await createAdopted(page, project);
        await openAdopted(page, project).click();
        const open = visibleStudio(page).getByRole('button', { name: 'AI Chat', exact: true });
        await open.press('Enter');
        const chat = page.getByRole('dialog', { name: 'AI Chat' });
        const prompt = chat.getByLabel('Запрос');
        await expect(prompt).toBeFocused();
        await expect(prompt).toHaveAccessibleDescription(/Необходимый резерв: 6 тест. ед./);
        await page.keyboard.press('Tab');
        const focus = await createFocusSnapshot(page);
        expect(focus.visible).toBe(true);
        expect(parseFloat(focus.outlineWidth ?? '')).toBeGreaterThan(0);
        await expect(chat.getByRole('button', { name: 'Использовать пример' })).toBeFocused();
        await page.keyboard.press('Enter');
        const submit = chat.getByRole('button', { name: 'Получить предложение' });
        await submit.press('Enter');
        await expect(chat.getByRole('status')).toContainText('Списано: 3 тест. ед.');
        const layout = await chat.evaluate(dialog => ({
          viewport: document.documentElement.clientWidth, page: document.documentElement.scrollWidth,
          dialog: dialog.clientWidth, content: dialog.scrollWidth,
        }));
        expect(layout.page).toBeLessThanOrEqual(layout.viewport);
        expect(layout.content).toBeLessThanOrEqual(layout.dialog);
        await evidence(page, info, `ai-budget-${width}-${mode}`);
        await page.keyboard.press('Escape');
        await expect(open).toBeFocused();
      } finally { await cleanup(children); }
    });
  }
}

test('AI Budget withholds stale availability after a lost second reply until verified status', async ({ page }, info) => {
  const children: Instance[] = [];
  try {
    const pilot = await start(children, [...safeFlags, '--ai-budget-fake']);
    await enter(page, pilot);
    const project = 'Синтетическая проверка доступности резерва';
    await libraryCreate(page, project);
    await openLibraryProject(page, project);
    const revision = await page.getByTestId('pilot-revision').textContent();
    let proposals = 0, writes = 0, statusRequests = 0;
    page.on('request', request => {
      if (request.url().endsWith(HEADING_PROPOSAL_ROUTE)) proposals++;
      if (request.url().endsWith(HEADING_BUDGET_STATUS_ROUTE)) statusRequests++;
      if (/\/commands\/(?:apply|save|create|add|write|update)-/.test(request.url())) writes++;
    });
    await page.getByRole('button', { name: 'AI Chat', exact: true }).click();
    const chat = page.getByRole('dialog', { name: 'AI Chat' });
    const submit = chat.getByRole('button', { name: 'Получить предложение' });
    await chat.getByRole('button', { name: 'Использовать пример' }).click();
    await submit.click();
    await expect(chat.getByRole('status')).toContainText('Списано: 3 тест. ед.');
    await expect(chat.getByText('Необходимый резерв: 6 тест. ед. Резерв доступен.', { exact: true })).toBeVisible();
    const ledger = new DatabaseSync(join(dirname(pilot.info.state), 'ai-budget.sqlite'), { readOnly: true });
    try {
      const pool = ledger.prepare(`SELECT cap, cap-(SELECT sum(coalesce(charged,reserved)) FROM attempts) AS remaining
        FROM policy`).get();
      expect(pool).toEqual({ cap: 10, remaining: 7 });
      await info.attach('shared-pool-direct-ledger-read', { body: JSON.stringify(pool), contentType: 'application/json' });
    } finally { ledger.close(); }
    await chat.getByRole('button', { name: 'Подготовить новый запрос' }).click();
    let lostBudget: unknown;
    await page.route('**/proposals/hero-heading-v1', async route => {
      const completed = await route.fetch({ maxRetries: 0 });
      expect(completed.status()).toBe(200);
      lostBudget = (await completed.json()).budget;
      await route.abort('failed');
    }, { times: 1 });
    await submit.click();
    await expect(chat.getByRole('status')).toContainText('Исход запроса уточняется');
    expect(lostBudget).toEqual({
      status: { state: 'SETTLED', units: 3 },
      quote: { reserveUnits: 6, reserveAvailable: false, heldUnits: 0 },
    });
    const beforeReconciliation = await chat.innerText();
    await info.attach('availability-before-reconciliation', {
      contentType: 'application/json',
      body: JSON.stringify({ ui: beforeReconciliation, committedBudget: lostBudget, proposals, statusRequests, writes }),
    });
    await evidence(page, info, 'ai-budget-lost-second-reply');
    await budgetCounters(pilot.info.state, writes, info, 2);
    expect(beforeReconciliation).toContain('Доступность уточняется.');
    expect(beforeReconciliation).not.toContain('Резерв доступен.');
    expect(beforeReconciliation).not.toContain('Резерв сейчас недоступен.');
    await expect(submit).toHaveAttribute('aria-disabled', 'true');

    // A temporary read error supplies no fresh availability.
    await page.route('**/proposals/hero-heading-status-v1', route => route.fulfill({ status: 503 }), { times: 1 });
    const statusButton = chat.getByRole('button', { name: 'Проверить статус' });
    await statusButton.press('Enter');
    await expect(chat.getByRole('status')).toContainText('Статус сейчас недоступен.');
    await expect(chat).toContainText('Доступность уточняется.');
    expect(proposals).toBe(2);

    await statusButton.press('Enter');
    await expect(chat.getByRole('status')).toContainText('Списано: 3 тест. ед.');
    await expect(chat.getByText('Необходимый резерв: 6 тест. ед. Резерв сейчас недоступен.', { exact: true })).toBeVisible();
    await expect(chat).not.toContainText('Доступность уточняется.');
    await expect(chat.getByLabel('Запрос')).toBeFocused();
    expect(statusRequests).toBe(3);
    expect(proposals).toBe(2);
    expect(writes).toBe(0);
    await expect(page.getByTestId('pilot-revision')).toHaveText(revision!);
    await budgetCounters(pilot.info.state, writes, info, 2);
    await evidence(page, info, 'ai-budget-second-reply-reconciled');
  } finally { await cleanup(children); }
});

for (const loseProof of [false, true]) {
  test(`AI Budget explicitly reconciles pre-reserve SQLite contention ${loseProof ? 'after losing the refusal proof and restart' : 'without restart'}`, async ({ page }, info) => {
    const children: Instance[] = [];
    const flags = [...safeFlags, '--ai-budget-fake'];
    try {
      let pilot = await start(children, flags);
      await enter(page, pilot);
      const project = 'Синтетическая проверка отказа до резерва';
      await libraryCreate(page, project);
      await openLibraryProject(page, project);
      const revision = await page.getByTestId('pilot-revision').textContent();
      const digest = await page.getByTestId('pilot-digest').textContent();
      const operations: string[] = [];
      let writes = 0;
      page.on('request', request => {
        if (request.url().endsWith(HEADING_PROPOSAL_ROUTE)) operations.push(request.postDataJSON().operationId);
        if (/\/commands\/(?:apply|save|create|add|write|update)-/.test(request.url())) writes++;
      });
      const opener = page.getByRole('button', { name: 'AI Chat', exact: true });
      const chat = page.getByRole('dialog', { name: 'AI Chat' });
      const submit = chat.getByRole('button', { name: 'Получить предложение' });
      const check = chat.getByRole('button', { name: 'Проверить статус' });
      const prepare = chat.getByRole('button', { name: 'Подготовить новый запрос' });
      await opener.press('Enter');
      await expect(chat).toContainText('Резерв доступен.');
      await chat.getByRole('button', { name: 'Использовать пример' }).press('Enter');
      const lock = new DatabaseSync(join(dirname(pilot.info.state), 'ai-budget.sqlite'));
      try {
        lock.exec('BEGIN IMMEDIATE');
        const [response] = await Promise.all([
          page.waitForResponse(item => item.url().endsWith(HEADING_PROPOSAL_ROUTE)),
          submit.press('Enter'),
        ]);
        expect(response.status()).toBe(503);
        expect((await response.json()).result).toEqual({ kind: 'rejected', code: 'AI_BUDGET_UNAVAILABLE' });
        await expect(chat.getByRole('status')).toContainText('Исход запроса уточняется');
        expect(operations).toHaveLength(1);
        expect(writes).toBe(0);
        await budgetCounters(pilot.info.state, writes, info, 0);
      } finally { lock.close(); }

      await page.keyboard.press('Escape');
      await expect(opener).toBeFocused();
      await opener.press('Enter');
      await expect(chat.getByRole('status')).toContainText('Исход запроса уточняется');
      await expect(prepare).toHaveCount(0);
      if (loseProof) {
        let response: unknown;
        await page.route('**/proposals/hero-heading-status-v1', async route => {
          const proof = await route.fetch({ maxRetries: 0 });
          response = await proof.json();
          await route.abort();
        }, { times: 1 });
        await check.press('Enter');
        await expect(chat.getByRole('status')).toContainText('Статус сейчас недоступен');
        expect(response).toMatchObject({ result: { state: 'NOT_ADMITTED' } });
        expect(await page.evaluate(() => Object.keys(sessionStorage).filter(key => key.startsWith('zarya-pilot-ai-attempt:'))
          .map(key => sessionStorage.getItem(key)))).toEqual([operations[0]]);
        await expect(prepare).toHaveCount(0);
        expect(operations).toHaveLength(1);
        expect(writes).toBe(0);
        await budgetCounters(pilot.info.state, writes, info, 0);
        const old = pilot.info;
        await pilot.close();
        pilot = await start(children, [...flags, '--resume', old.state, '--port', new URL(old.url).port]);
        await enter(page, pilot);
        await openLibraryProject(page, project);
        await opener.press('Enter');
      } else {
        const [status] = await Promise.all([
          page.waitForResponse(item => item.url().endsWith(HEADING_BUDGET_STATUS_ROUTE)),
          check.press('Enter'),
        ]);
        const result = await status.json();
        await info.attach('reconciliation-response', { body: JSON.stringify(result), contentType: 'application/json' });
        expect(result.result).toEqual({ state: 'NOT_ADMITTED' });
        expect(result.budget).toEqual({ status: { state: 'NOT_ADMITTED' },
          quote: { reserveUnits: 6, reserveAvailable: true, heldUnits: 0 } });
      }
      await expect(chat.getByRole('status')).toContainText('Запрос не был зарегистрирован');
      expect(operations).toHaveLength(1);
      expect(writes).toBe(0);
      await budgetCounters(pilot.info.state, writes, info, 0);
      if (!loseProof) await expect(chat.getByLabel('Запрос')).toBeFocused();
      await prepare.press('Enter');
      await expect(chat.getByLabel('Запрос')).toBeFocused();
      await chat.getByRole('button', { name: 'Использовать пример' }).press('Enter');
      await expect(chat).toContainText('Резерв доступен.');
      expect(operations).toHaveLength(1);
      await submit.press('Enter');
      await expect(chat.getByRole('region', { name: 'Предложение' })).toBeVisible();
      await expect(chat).toContainText('Списано: 3 тест. ед.');
      expect(operations).toHaveLength(2);
      expect(operations[1]).not.toBe(operations[0]);
      expect(writes).toBe(0);
      await expect(page.getByTestId('pilot-revision')).toHaveText(revision!);
      await expect(page.getByTestId('pilot-digest')).toHaveText(digest!);
      await budgetCounters(pilot.info.state, writes, info);
    } finally { await cleanup(children); }
  });
}
