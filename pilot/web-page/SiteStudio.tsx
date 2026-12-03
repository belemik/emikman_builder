import { useCallback, useEffect, useLayoutEffect, useId, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { normalizeSiteSlug, siteSlug, SITE_PAGE_LIMIT, type PersistedSite, type SiteMetadata } from '../../src/projects/site-manifest.dto';
import type { SiteShell } from '../../src/projects/site-shell.dto';
import { SiteShellPart } from './SiteShell';
import { ThemeSelect } from '../../src/studio/Theme';
import { ShellHeader } from '../../src/workspace/Navigation';
import { WebPageRenderer } from '../../src/web-page/WebPageRenderer';
import type { EditableWebPage } from '../../src/web-page/component-page';
import type { WebPageDocumentSummary } from '../../src/projects/web-page-repository.dto';
import { dispatch, openPage, parseLocator, readPage, type Locator } from './client';
import { defaultSitePage, routePage, SITE_MANIFEST_VERSION, siteDraftMetadata, siteId, validateSiteManifest, type SiteManifest } from './site-manifest';

export type SiteView = 'editor' | 'structure' | 'site';
type PageDraft = { slug?: string; title?: string };
export type SiteEdits = {
  pages?: Readonly<Record<string, PageDraft>>;
  order?: readonly string[];
  home?: string;
};
type PreviewRead = { locator: Locator | null; path: string; token: string; revisionId?: string; sha?: string };
type ReadState = { read: PreviewRead; kind: 'ready'; page: EditableWebPage }
  | { read: PreviewRead; kind: 'busy' | 'session-expired' | 'denied' | 'unverified' | 'unavailable' };

const readMessages = {
  busy: 'Очередь чтения занята. Повторите загрузку этой страницы.',
  'session-expired': 'Сессия истекла. Используйте «Повторная авторизация», чтобы продолжить просмотр.',
  denied: 'Нет доступа к этой ревизии страницы.',
  unverified: 'Не удалось подтвердить содержимое закреплённой ревизии. Редактирование заблокировано.',
  unavailable: 'Не удалось загрузить страницу. Повторите чтение этой ревизии.',
};

export type PreviewSelection = { path: string; documentId?: string; revisionId?: string; projectRevisionId?: string; sha256?: string };
type PreviewNavigation = {
  onSessionExpired: (token: string) => void;
  selection: PreviewSelection | null;
  onSelect: (selection: PreviewSelection) => void;
};
function pinRoute(manifest: SiteManifest, path: string): PreviewSelection {
  const page = routePage(manifest, path);
  return { path, documentId: page?.documentId, revisionId: page?.revisionId, projectRevisionId: page?.projectRevisionId, sha256: page?.sha256 };
}

function SitePreview({ manifest, token, documents, shell, shellDirty, editingLocked, onNavigate, onEdit, selection, onSelect, onSessionExpired }: PreviewNavigation & {
  manifest: SiteManifest; token: string; documents: readonly WebPageDocumentSummary[];
  shell: SiteShell | null; shellDirty: boolean; editingLocked: boolean;
  onNavigate: () => void; onEdit: (document: WebPageDocumentSummary) => void;
}) {
  const [width, setWidth] = useState(1080);
  const pin = selection ?? pinRoute(manifest, '/');
  const { path } = pin;
  const initialPin = useRef(pin);
  const [state, setState] = useState<ReadState | null>(null);
  const [attempt, setAttempt] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const pageAtRoute = routePage(manifest, path);
  const selected = pageAtRoute && pageAtRoute.documentId === pin.documentId && pageAtRoute.revisionId === pin.revisionId
    && pageAtRoute.projectRevisionId === pin.projectRevisionId && pageAtRoute.sha256 === pin.sha256 ? pageAtRoute : undefined;
  const doc = documents.find(item => item.documentId === selected?.documentId && item.revision.projectId === manifest.projectId);
  const selectPath = useCallback((next: string) => {
    if (path === next && selected) return;
    onNavigate();
    onSelect(pinRoute(manifest, next));
  }, [path, selected, manifest, onSelect, onNavigate]);

  function followLink(event: MouseEvent<HTMLElement>) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const href = event.target instanceof Element
      ? event.target.closest<HTMLAnchorElement>('a[href^="#/"]')?.getAttribute('href') : null;
    if (href) selectPath(href.slice(1));
  }

  useLayoutEffect(() => {
    onSelect(initialPin.current);
    window.history.replaceState(null, '', '#' + initialPin.current.path);
    return () => window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }, [onSelect]);

  useEffect(() => {
    const change = () => {
      if (window.location.hash.startsWith('#/')) selectPath(window.location.hash.slice(1));
      else if (!window.location.hash) selectPath('/');
    };
    window.addEventListener('hashchange', change);
    return () => window.removeEventListener('hashchange', change);
  }, [selectPath]);

  // Compare the locator by value. List refreshes can return new objects for the same revision.
  const locatorText = doc ? JSON.stringify({ documentId: doc.documentId, revision: doc.revision }) : '';
  const revisionId = selected?.revisionId, sha = selected?.sha256;
  const read = useMemo(() => ({ locator: parseLocator(locatorText), path, token, revisionId, sha }),
    [locatorText, path, token, revisionId, sha]);
  const current = state?.read === read ? state : null;
  useLayoutEffect(() => {
    const { locator } = read;
    if (!locator) return;
    const controller = new AbortController();
    const { signal } = controller;
    const finish = (next: ReadState) => { if (!signal.aborted) setState(next); };
    setState(null);
    heading.current?.focus();
    void (async () => {
      let response: Record<string, unknown>;
      try {
        response = await dispatch(read.token, readPage(locator), false, signal);
      } catch {
        finish({ read, kind: 'unavailable' });
        return;
      }
      if (signal.aborted) return;
      if (response.kind === 'session-expired' || response.kind === 'denied') {
        if (response.kind === 'session-expired') onSessionExpired(read.token);
        finish({ read, kind: response.kind });
        return;
      }
      if (response.kind === 'read-busy') {
        finish({ read, kind: 'busy' });
        return;
      }
      try {
        const result = await openPage(response, locator);
        if (result.confirmed.revisionId !== read.revisionId || result.confirmed.sha256 !== read.sha) throw Error('SITE_PAGE_PIN');
        finish({ read, kind: 'ready', page: result.page });
      } catch {
        finish({ read, kind: 'unverified' });
      }
    })();
    return () => controller.abort();
  }, [read, attempt, onSessionExpired]);

  return <section className="live-site-preview" aria-label="Preview сайта" onClickCapture={followLink}>
    {shellDirty && <p>Preview показывает черновик общей оболочки.</p>}
    {shell && <label className="live-preview-page">Страница Preview<select value={selected?.documentId ?? ''} onChange={event => {
      const page = manifest.pages.find(item => item.documentId === event.target.value);
      if (page) {
        selectPath('/' + page.slug);
        window.location.hash = '/' + page.slug;
      }
    }}>
      {!selected && <option value="">Выберите страницу</option>}
      {manifest.pages.map(page => <option key={page.documentId} value={page.documentId}>{page.title}</option>)}
    </select></label>}
    {shell && <div className="zs-row" role="group" aria-label="Ширина Preview сайта">
      {[{ name: 'Desktop', width: 1080 }, { name: 'Tablet', width: 768 }, { name: 'Mobile', width: 390 }].map(device =>
        <button type="button" className="z-button" aria-pressed={width === device.width} key={device.name}
          onClick={() => setWidth(device.width)}>{device.name}</button>)}
    </div>}
    {(!shell || !selected) && <nav aria-label="Навигация сайта">
      <a className="z-button" href="#/" aria-current={path === '/' ? 'page' : undefined}>Главная</a>
      {manifest.pages.map(page => <a className="z-button" key={page.documentId} href={'#/' + page.slug}
        aria-current={path === '/' + page.slug ? 'page' : undefined}>{page.title}</a>)}
    </nav>}
    <h2 ref={heading} tabIndex={-1}>{selected?.title ?? 'Маршрут не поддерживается'}</h2>
    {doc && <button className="z-button" type="button"
      disabled={editingLocked || current?.kind !== 'ready'}
      onClick={() => { if ((window.location.hash.slice(1) || '/') === path) onEdit(doc); }}>Редактировать эту страницу</button>}
    {!selected ? <p role="status">{pin.documentId ? 'Прежняя страница или её ревизия недоступна. Выберите страницу для просмотра.' : 'У проекта нет страницы по этому адресу.'}</p>
      : !doc ? <p role="alert">Подтверждённый документ недоступен. Выберите страницу для просмотра.</p>
      : !current ? <p role="status">Загружаем подтверждённую страницу…</p>
        : current.kind !== 'ready' ? <>
          <p role="alert">{readMessages[current.kind]}</p>
          {(current.kind === 'busy' || current.kind === 'unavailable') && <button className="z-button" type="button"
            onClick={() => setAttempt(n => n + 1)}>Повторить загрузку страницы</button>}
        </>
          : <div className={'live-site-paper' + (shell ? ' site-shell-paper' : '')}
            style={shell ? { width: 'min(100%, ' + width + 'px)' } : undefined} onClick={event => {
            const link = (event.target as Element).closest<HTMLAnchorElement>('a[href^="#web-page-"]');
            const target = link?.getAttribute('href');
            if (!target) return;
            const section = document.getElementById(target.slice(1));
            if (!section || !event.currentTarget.contains(section)) return;
            event.preventDefault();
            section.focus();
            section.scrollIntoView({ block: 'start' });
          }}>{shell && <SiteShellPart part="site-header" shell={shell} pages={manifest.pages}
              home={manifest.homeDocumentId} current={selected.documentId} />}
            <WebPageRenderer page={current.page} />
            {shell && <SiteShellPart part="site-footer" shell={shell} pages={manifest.pages}
              home={manifest.homeDocumentId} current={selected.documentId} />}</div>}
  </section>;
}

export function SiteStudio({ view, projectId, documents, complete, listUnavailable, token, activeId, busy, editingLocked, canAdd, canSave, snapshot, shell, shellDirty, siteState,
  draft, feedback, onAdd, onSave, onRetry, onView, onEdit, onWorkspace, onDraftChange, onPreviewNavigate, selection, onSelect, onSessionExpired }: PreviewNavigation & {
  view: SiteView; projectId: string; documents: readonly WebPageDocumentSummary[]; complete: boolean; listUnavailable: boolean; token: string; activeId: string;
  busy: boolean; editingLocked: boolean; canAdd: boolean; canSave: boolean; snapshot: PersistedSite | null; shell: SiteShell | null; shellDirty: boolean;
  siteState: 'loading' | 'error' | 'ready'; draft: SiteEdits | null;
  feedback: ReactNode; onAdd: () => void; onSave: (site: SiteMetadata) => void; onRetry: () => void;
  onView: (view: SiteView) => void; onEdit: (doc: WebPageDocumentSummary) => void;
  onWorkspace: () => void; onDraftChange: (draft: SiteEdits) => void; onPreviewNavigate: () => void;
}) {
  const [position, setPosition] = useState('');
  const moveFocus = useRef<string | null>(null);
  const homeName = useId();
  const rest = [...documents].sort((a,b) => a.documentId.localeCompare(b.documentId));
  const savedPages = new Map(snapshot?.pages.map(page => [page.documentId, page]));
  const ids = [...new Set([...(draft?.order ?? []), ...savedPages.keys(), ...rest.map(doc => doc.documentId)])];
  const pages = ids.flatMap(id => {
    const doc = documents.find(item => item.documentId === id);
    if (!doc) return [];
    const saved = savedPages.get(id);
    const metadata = saved ? { title: saved.title, slug: saved.slug } : {};
    return [{ ...defaultSitePage(doc), ...metadata, ...draft?.pages?.[id] }];
  });
  const manifest: SiteManifest = {
    version: SITE_MANIFEST_VERSION, siteId: siteId(projectId), projectId, homeDocumentId: draft?.home ?? snapshot?.homeDocumentId ?? pages[0]?.documentId ?? '', pages,
  };
  const mismatchedPins = snapshot?.pages.some(page => {
    const doc = documents.find(entry => entry.documentId === page.documentId);
    return doc?.revisionId !== page.revisionId || doc.sha256 !== page.sha256;
  });
  const issue = siteState !== 'ready' || listUnavailable ? null
    : mismatchedPins ? 'Список страниц не совпадает с подтверждённой структурой. Откройте проект через Workspace.'
      : !complete ? 'Список подтверждённых страниц неполный. Загрузите документы в Workspace.'
        : validateSiteManifest(manifest, projectId, documents);
  const slugCounts = new Map<string, number>();
  for (const page of pages) {
    const slug = siteSlug(page.slug);
    if (slug) slugCounts.set(slug, (slugCounts.get(slug) ?? 0) + 1);
  }
  const preview = { ...manifest, pages: pages.map(page => ({ ...page, slug: normalizeSiteSlug(page.slug) })) };
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (view !== 'editor') title.current?.focus(); }, [view]);

  useEffect(() => {
    if (!moveFocus.current) return;
    document.getElementById(moveFocus.current)?.focus();
    moveFocus.current = null;
  }, [draft?.order]);

  function edit(id: string, update: PageDraft) {
    onDraftChange({ ...draft, pages: { ...draft?.pages, [id]: { ...draft?.pages?.[id], ...update } } });
  }

  function move(index: number, delta: -1 | 1) {
    const next = pages.map(page => page.documentId);
    const target = index + delta;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    const page = pages[index];
    moveFocus.current = homeName + '-row-' + page.documentId;
    onDraftChange({ ...draft, order: next });
    setPosition(page.title + ' · позиция ' + (target + 1) + ' из ' + pages.length);
  }

  if (view === 'editor') return null;
  return <main className="live-site">
    <ShellHeader identity={<h1 ref={title} tabIndex={-1}>{view === 'site' ? 'Preview сайта' : 'Структура сайта'}</h1>}
      theme={<ThemeSelect />} />
    <div className="live-site-body">
    {siteState === 'ready' && !listUnavailable && <p className="live-site-note">{draft ? 'Есть несохранённые изменения структуры.' : snapshot ? 'Открыта подтверждённая структура сайта.' : 'Структура по умолчанию. Сохраните её, чтобы открыть после перезапуска.'}</p>}
    <div className="live-site-actions">
      <button className="z-button" type="button" onClick={() => onView('editor')} disabled={busy}>Вернуться в Editor</button>
      <button className="z-button" type="button" onClick={onWorkspace} disabled={busy}>К Workspace</button>
      {view === 'site'
        ? <button className="z-button" type="button" onClick={() => onView('structure')}>Структура сайта</button>
        : <><button className="z-button" type="button" onClick={onAdd} disabled={!canAdd || siteState !== 'ready'}>Добавить страницу</button>
          <button className="z-button z-primary" type="button" onClick={() => onSave(siteDraftMetadata(manifest))}
            disabled={busy || !canSave || listUnavailable || siteState !== 'ready' || !!issue || (!draft && !!snapshot)}>Сохранить структуру</button>
          <button className="z-button" type="button" onClick={() => onView('site')} disabled={busy || listUnavailable || siteState !== 'ready' || !!issue}>Preview сайта</button></>}
    </div>
    {feedback}
    <p className="live-site-position" role="status">{position}</p>
    {issue && <p role="alert">{issue}</p>}
    {documents.length >= SITE_PAGE_LIMIT && <p>Достигнут лимит страниц локального профиля ({SITE_PAGE_LIMIT}).</p>}
    {view === 'structure' && siteState === 'ready' && !listUnavailable && <p className="live-site-note">Название в навигации хранится отдельно от заголовка Hero. Черновик структуры живёт в этой вкладке.</p>}
    {view === 'site' && <p>Навигация показывает текущую структуру сайта. Содержимое страниц открывается по подтверждённым ревизиям.</p>}
    {siteState === 'loading' && <p aria-live="polite">Читаем подтверждённую структуру…</p>}
    {siteState === 'error' && <p role="alert">Не удалось прочитать структуру. <button type="button" className="z-button" onClick={onRetry}>Повторить чтение</button></p>}
    {view === 'site' && !issue && !listUnavailable && siteState === 'ready' ? <SitePreview onSessionExpired={onSessionExpired} selection={selection} onSelect={onSelect} manifest={preview} token={token} documents={documents} shell={shell} shellDirty={shellDirty}
      editingLocked={busy || editingLocked} onNavigate={onPreviewNavigate} onEdit={onEdit} />
      : view === 'structure' && siteState === 'ready' && !listUnavailable && <ol className="live-site-pages" aria-label="Порядок страниц">
        {pages.map((page, index) => {
          const rowId = homeName + '-row-' + page.documentId;
          const slug = siteSlug(page.slug);
          const slugError = !slug ? 'Укажите свободный адрес, например event-program. Используйте латинские буквы, цифры и дефис.'
            : (slugCounts.get(slug) ?? 0) > 1 ? 'Этот адрес уже используется другой страницей.' : '';
          const nameError = !page.title.trim() ? 'Введите название страницы.' : '';
          return <li key={page.documentId} id={rowId} tabIndex={-1} aria-label={'Страница ' + (index + 1)}>
            {page.documentId === activeId && <small className="live-site-current">Открыта в редакторе</small>}
            <label><span id={rowId + '-title-label'}>Название</span><input aria-labelledby={rowId + '-title-label'} disabled={editingLocked} maxLength={100} value={page.title}
              aria-invalid={!!nameError || undefined} aria-describedby={nameError ? rowId + '-title' : undefined}
              onChange={e => edit(page.documentId, { title: e.target.value })} />
              {nameError && <small id={rowId + '-title'}>{nameError}</small>}</label>
            <label><span id={rowId + '-slug-label'}>Slug</span><input aria-labelledby={rowId + '-slug-label'} disabled={editingLocked} maxLength={64} spellCheck={false} value={page.slug}
              aria-invalid={!!slugError || undefined} aria-describedby={slugError ? rowId + '-slug' : undefined}
              onChange={e => edit(page.documentId, { slug: e.target.value })} />
              {slugError && <small id={rowId + '-slug'}>{slugError}</small>}</label>
            <label><input type="radio" name={homeName} disabled={editingLocked} checked={manifest.homeDocumentId === page.documentId}
              onChange={() => onDraftChange({ ...draft, home: page.documentId })} /> Главная</label>
            <div>
              <button className="z-button" type="button" onClick={() => move(index, -1)} disabled={editingLocked || index === 0}>Выше</button>
              <button className="z-button" type="button" onClick={() => move(index, 1)} disabled={editingLocked || index === pages.length - 1}>Ниже</button>
              <button className="z-button" type="button" disabled={editingLocked}
                onClick={() => { const doc = documents.find(item => item.documentId === page.documentId); if (doc) onEdit(doc); }}>Открыть в Editor</button>
            </div>
          </li>;
        })}
      </ol>}
    </div>
  </main>;
}
