import { useEffect, useId, useRef, useState } from 'react';
import { parseSiteShell, SITE_SHELL_VERSION, type SiteShell } from '../../src/projects/site-shell.dto';
import type { SiteMetadata } from '../../src/projects/site-manifest.dto';

export type ShellLayer = 'site-header' | 'site-footer';
type Pages = SiteMetadata['pages'];

export function defaultShell(pages: Pages): SiteShell {
  return { version: SITE_SHELL_VERSION, header: { siteName: 'Сайт события', links: pages.map(p => p.documentId) },
    footer: { text: '', tone: 'neutral', links: [] } };
}

export function SiteShellPart({ part, shell, pages, home, current, onSelect, onNavigate }: {
  part: ShellLayer; shell: SiteShell; pages: Pages; home: string; current: string;
  onSelect?: (trigger: HTMLElement) => void; onNavigate?: (documentId: string) => void;
}) {
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  function routeLink(page: Pages[number], isHome = false) {
    return <a key={page.documentId} aria-current={page.documentId === current ? 'page' : undefined} href={isHome ? '#/' : '#/' + page.slug}
      onClick={event => {
        if (onSelect || onNavigate) {
          event.preventDefault();
          if (onNavigate) onNavigate(page.documentId);
          else onSelect?.(event.currentTarget);
        }
        setExpanded(false);
      }}>{isHome ? shell.header.siteName : page.title}</a>;
  }

  function menu(ids: readonly string[]) {
    return ids.map(id => {
      const page = pages.find(entry => entry.documentId === id);
      return page ? routeLink(page) : null;
    });
  }

  const title = part === 'site-header' ? 'Header' : 'Footer';
  const picker = onSelect && <button type="button" className="site-shell-picker" onClick={event => onSelect(event.currentTarget)}>Выбрать {title}</button>;
  if (part === 'site-footer') return <footer data-site-shell={part} data-tone={shell.footer.tone} aria-label="Footer сайта">
    {picker}<strong>{shell.header.siteName}</strong><p>{shell.footer.text}</p>
    <nav aria-label="Ссылки Footer">{menu(shell.footer.links)}</nav>
  </footer>;

  const homePage = pages.find(page => page.documentId === home);
  return <header data-site-shell={part} aria-label="Header сайта" data-expanded={expanded}
    onKeyDown={event => {
      if (event.key === 'Escape' && expanded) {
        event.stopPropagation();
        setExpanded(false);
        toggle.current?.focus();
      }
    }}>
    {picker}{homePage ? routeLink(homePage, true) : <strong>{shell.header.siteName}</strong>}
    <button type="button" ref={toggle} className="site-shell-menu-toggle" aria-expanded={expanded} aria-controls={id}
      onClick={() => setExpanded(value => !value)}>{expanded ? 'Закрыть меню' : 'Меню сайта'}</button>
    <nav id={id} aria-label="Навигация Header">{menu(shell.header.links)}</nav>
  </header>;
}

export function ShellInspector({ layer, draft, saved, pages, locked, saveBlocked, confirmed, onChange, onConfirm, onReset, onSave }: {
  layer: ShellLayer; draft: SiteShell; saved: SiteShell | null; pages: Pages; locked: boolean; saveBlocked: boolean; confirmed: boolean;
  onChange: (next: SiteShell) => void; onConfirm: (value: boolean) => void; onReset: () => void; onSave: () => void;
}) {
  const [target, setTarget] = useState('');
  const [position, setPosition] = useState('');
  const rowPrefix = useId();
  const focusRow = useRef<string | null>(null);
  const name = layer === 'site-header' ? 'Header' : 'Footer';
  const header = layer === 'site-header';
  const links = header ? draft.header.links : draft.footer.links;
  useEffect(() => {
    if (!focusRow.current) return;
    document.getElementById(rowPrefix + focusRow.current)?.focus();
    focusRow.current = null;
  }, [links, rowPrefix]);
  const available = pages.filter(page => !links.includes(page.documentId));
  const baseline = saved ?? defaultShell(pages);
  const changes = [
    draft.header.siteName !== baseline.header.siteName && 'Название сайта',
    JSON.stringify(draft.header.links) !== JSON.stringify(baseline.header.links) && 'Ссылки и порядок меню Header',
    draft.footer.text !== baseline.footer.text && 'Текст Footer',
    draft.footer.tone !== baseline.footer.tone && 'Оформление Footer',
    JSON.stringify(draft.footer.links) !== JSON.stringify(baseline.footer.links) && 'Ссылки и порядок Footer',
  ].filter(Boolean);
  const canConfirm = !saved || changes.length > 0;
  function setLinks(next: readonly string[]) {
    onChange(header ? { ...draft, header: { ...draft.header, links: next } } : { ...draft, footer: { ...draft.footer, links: next } });
  }
  function move(index: number, delta: number) {
    const next = [...links];
    const to = index + delta;
    [next[index], next[to]] = [next[to], next[index]];
    const id = links[index];
    focusRow.current = id;
    setPosition((pages.find(page => page.documentId === id)?.title ?? 'Ссылка') + ' · позиция ' + (to + 1) + ' из ' + links.length);
    setLinks(next);
  }
  return <div className="ze-inspector-content site-shell-inspector">
    <h3>{name} · общий компонент</h3>
    {!saved && <p>Оболочка по умолчанию. Её можно сохранить или настроить перед сохранением.</p>}
    <fieldset disabled={locked}>
      {header ? <label>Название сайта<input maxLength={80} value={draft.header.siteName}
        onChange={e => onChange({ ...draft, header: { ...draft.header, siteName: e.target.value } })} /></label>
        : <><label>Текст Footer<textarea maxLength={240} value={draft.footer.text}
          onChange={e => onChange({ ...draft, footer: { ...draft.footer, text: e.target.value } })} /></label>
          <label>Оформление Footer<select value={draft.footer.tone} onChange={e => onChange({ ...draft,
            footer: { ...draft.footer, tone: e.target.value === 'accent' ? 'accent' : 'neutral' } })}>
            <option value="neutral">Нейтральное</option><option value="accent">Акцентное</option>
          </select></label></>}
      <ol aria-label={'Ссылки ' + name}>{links.map((id, index) => <li key={id} id={rowPrefix + id} tabIndex={-1}>
        <span>{pages.find(page => page.documentId === id)?.title ?? 'Страница недоступна'}</span>
        <div className="zs-row">
          <button type="button" className="z-button" disabled={index === 0} onClick={() => move(index, -1)}>Выше</button>
          <button type="button" className="z-button" disabled={index === links.length - 1} onClick={() => move(index, 1)}>Ниже</button>
          <button type="button" className="z-button" onClick={() => setLinks(links.filter(link => link !== id))}>Убрать</button>
        </div>
      </li>)}</ol>
      <p className="live-site-position" role="status">{position}</p>
      <label>Целевая страница<select value={target} onChange={e => setTarget(e.target.value)}>
        <option value="">Выбрать страницу</option>{available.map(page => <option key={page.documentId} value={page.documentId}>{page.title}</option>)}
      </select></label>
      <button type="button" className="z-button" disabled={!available.some(page => page.documentId === target)}
        onClick={() => { setLinks([...links, target]); setTarget(''); }}>Добавить ссылку</button>
    </fieldset>
    <p>Поддерживаются текст, внутренние ссылки и два оформления Footer. Логотипы и произвольный код вне этого профиля.</p>
    <section aria-label="Затронутые страницы">
      <h4>Затронутые страницы</h4><ul>{pages.map(page => <li key={page.documentId}>{page.title}</li>)}</ul>
      <h4>Изменённые свойства</h4>{changes.length > 0
        ? <ul>{changes.map(change => <li key={String(change)}>{change}</li>)}</ul> : <p>Нет изменений.</p>}
      <p>Проверьте страницы из навигации проекта в Canvas или Preview. Site Shell сохраняется отдельно от Hero.</p>
    </section>
    {!parseSiteShell(draft) && <p role="alert">Проверьте название и текст. Допустим обычный текст без HTML.</p>}
    <label className="site-shell-confirm"><input type="checkbox" checked={confirmed} disabled={locked || !canConfirm}
      onChange={e => onConfirm(e.target.checked)} />Подтверждаю изменение общих компонентов</label>
    <button type="button" className="z-button z-primary" disabled={locked || saveBlocked || !confirmed || !canConfirm || !parseSiteShell(draft)} onClick={onSave}>Сохранить Site Shell</button>
    <button type="button" className="z-button" disabled={locked || !changes.length} onClick={onReset}>Отменить изменения Site Shell</button>
  </div>;
}
