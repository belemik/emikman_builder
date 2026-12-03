import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type Ref, type RefObject } from 'react';
import { BrandMark, Glyph } from '../studio/Controls';
import type { User } from '../account';
import { Avatar, CloseButton, Icon } from '../ui';
import { Popover, containDialogTab } from './Overlays';
import type { MockProject } from './model';

export function ShellHeader({ identity, context, theme, actions, className }: {
  identity: ReactNode; context?: ReactNode; theme: ReactNode; actions?: ReactNode; className?: string;
}) {
  return <header className={className ? 'zs-shell-header ' + className : 'zs-shell-header'}>
    <div className="zs-shell-identity">{identity}</div>
    {context && <div className="zs-shell-context">{context}</div>}
    <div className="zs-shell-actions">{theme}{actions}</div>
  </header>;
}

export function ShellSidebar({ label, children, className, ref }: { label: string; children: ReactNode; className?: string; ref?: Ref<HTMLElement> }) {
  return <aside ref={ref} className={className ? 'zs-shell-rail ' + className : 'zs-shell-rail'} aria-label={label}>{children}</aside>;
}

export function ShellNavbar({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return <nav className={className ? 'zs-shell-navbar ' + className : 'zs-shell-navbar'} aria-label={label}>{children}</nav>;
}

export function ShellNavGroup({ children }: { children: ReactNode }) {
  return <div className="zs-shell-nav-group">{children}</div>;
}

export function ShellLocation({ section }: { section: string }) {
  return <div className="zs-shell-location">
    <span>Workspace</span><strong title={section}>{section}</strong>
  </div>;
}

export function useNarrow() {
  const [narrow, setNarrow] = useState(() => typeof window !== 'undefined' && window.matchMedia('(max-width: 800px)').matches);
  useEffect(() => {
    const media = window.matchMedia('(max-width: 800px)');
    const sync = () => setNarrow(media.matches); sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);
  return narrow;
}

/** Restore focus when the breakpoint unmounts the element that held it. */
export function useResizeFocus<T extends HTMLElement>(restore: boolean, destination: RefObject<HTMLElement | null>) {
  const source = useRef<T>(null);
  const lostFocus = useRef(false);
  const attach = useCallback((element: T | null) => {
    const previous = source.current;
    if (!element && previous) lostFocus.current = previous.contains(previous.ownerDocument.activeElement);
    source.current = element;
  }, []);
  useLayoutEffect(() => {
    const hadFocus = lostFocus.current;
    lostFocus.current = false;
    const target = destination.current;
    if (!restore || !hadFocus || !target?.getClientRects().length) return;
    const document = target.ownerDocument;
    if (document.activeElement === document.body || document.activeElement === document.documentElement) {
      target.focus({ preventScroll: true });
    }
  });
  return attach;
}

function SidebarSection({ title, children }: { title: string; children: ReactNode }) {
  const [open, setOpen] = useState(true); const id = useId();
  return <section className="z-side-section">
    <button type="button" className="z-section-toggle" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
      <span>{title}</span><span className={open ? '' : 'z-folded'}><Icon name="arrow-down" /></span>
    </button>
    <div id={id} hidden={!open} className="z-side-list">{children}</div>
  </section>;
}

function ProfileMenu({ onSettings, onHelp, onTechnical, user, accountAction, onDemoExit }: { onSettings: () => void; onHelp: () => void; onTechnical: () => void; user?: User; accountAction?: ReactNode; onDemoExit?: () => void }) {
  const [open, setOpen] = useState(false); const trigger = useRef<HTMLButtonElement>(null);
  return <div className="z-profile">
    {open && <Popover label="Меню пользователя" trigger={trigger} onClose={() => setOpen(false)}>
      <p className="z-popover-label">{user ? 'Профиль ЗАРЯ' : 'Демо-профиль ЗАРЯ'}</p>
      <button type="button" onClick={() => { setOpen(false); onSettings(); }}><Icon name="settings-01" />Настройки</button>
      <button type="button" onClick={() => { setOpen(false); onHelp(); }}>Справка</button>
      <button type="button" onClick={() => { setOpen(false); onTechnical(); }}>Технический раздел</button>
      <hr />
      {user ? accountAction ?? <button type="button" disabled aria-describedby="z-logout-reason">Выйти</button> : <button type="button" disabled={!onDemoExit} onClick={onDemoExit}><Icon name="log-out-01" />Завершить демо</button>}
      <p id="z-logout-reason" className="z-muted">{user ? accountAction ? 'Выход завершает текущую серверную сессию.' : 'Действие выхода не подключено.' : 'Публичная демоверсия без серверной сессии. Завершение закрывает демо; холст лаборатории остаётся в браузере.'}</p>
    </Popover>}
    <button type="button" className="z-profile-trigger" ref={trigger} data-profile-trigger aria-label={user ? `Открыть профиль ${user.username}` : 'Открыть демонстрационный профиль'} aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen(!open)}>
      <Avatar initials={user?.username ?? 'Д'} size="32" /><span><strong>{user?.username ?? 'Демо-профиль'}</strong><small>{user ? 'Подтверждённая сессия' : 'Без подтверждённой сессии'}</small></span><Icon name="arrow-up" />
    </button>
  </div>;
}

export function Sidebar({ mobile, allProjects, recentIds, currentProject, section, onChat, onNewChat, onHome, onAll, onHistory, onLibraries, onPersonal, onProject, onToggle, onSettings, onHelp, onTechnical, user, accountAction, onDemoExit }: {
  mobile: boolean; allProjects: readonly MockProject[]; recentIds: readonly string[]; currentProject: string | null;
  section: string; onChat: () => void; onNewChat: () => void; onHome: () => void; onAll: () => void; onHistory: () => void; onLibraries: () => void; onPersonal?: () => void; onProject: (id: string) => void; onToggle: () => void;
  onSettings: () => void; onHelp: () => void; onTechnical: () => void; user?: User; accountAction?: ReactNode; onDemoExit?: () => void;
}) {
  return <div className="z-side-content">
    <div className="z-side-head zs-shell-rail-heading"><button type="button" className="z-brand" aria-label="ЗАРЯ — главная Workspace" onClick={onHome}><BrandMark />ЗАРЯ</button>
      {mobile && <CloseButton size="l" label="Закрыть меню" onClick={onToggle} />}
    </div>
    <button type="button" className="z-new-chat" onClick={onNewChat}><Icon name="plus" />Новый чат</button>
    <ShellNavbar label="Проекты и недавние" className="z-side-scroll">
      <ShellNavGroup>
        <button aria-current={section === 'Главная' ? 'page' : undefined} onClick={onHome}><Glyph name="home" />Главная</button>
        <button aria-current={section === 'Проекты' ? 'page' : undefined} onClick={onAll}><Glyph name="folder" />Проекты</button>
        <button aria-current={section === 'AI-чат' ? 'page' : undefined} onClick={onChat}><Glyph name="chat" />AI-чат</button>
        <button aria-current={section === 'Дизайн-системы' ? 'page' : undefined} onClick={onLibraries}><Glyph name="grid" />Дизайн-системы</button>
        <button onClick={onHistory}><Glyph name="history" />История</button>
        {onPersonal && <button aria-current={section === 'Мои проекты' ? 'page' : undefined} onClick={onPersonal}><Glyph name="folder" />Мои проекты</button>}
      </ShellNavGroup>
      <SidebarSection title="Недавние"><p className="z-sr">Примеры и открытия в этой демосессии</p>
        {recentIds.map(id => allProjects.find(project => project.id === id)).filter((item): item is MockProject => !!item).map(project => <button type="button" key={project.id} aria-current={currentProject === project.id ? 'page' : undefined} onClick={() => onProject(project.id)}><Glyph name="page" />{project.name}</button>)}
      </SidebarSection>
    </ShellNavbar>
    <ProfileMenu onSettings={onSettings} onHelp={onHelp} onTechnical={onTechnical} user={user} accountAction={accountAction} onDemoExit={onDemoExit} />
  </div>;
}

/** Native modal navigation provides inert background and keyboard focus trapping. */
export function MobileNavigation({ open, onClose, content, children }: { open: boolean; onClose: () => void; content: RefObject<HTMLDivElement | null>; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null); const close = useRef(onClose); close.current = onClose;
  useEffect(() => {
    const dialog = ref.current; if (!open || !dialog) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const bodyOverflow = document.body.style.overflow;
    const main = content.current; const mainOverflow = main?.style.overflow ?? ''; const top = main?.scrollTop ?? 0;
    const position = { x: window.scrollX, y: window.scrollY };
    document.body.style.overflow = 'hidden'; if (main) main.style.overflow = 'hidden';
    dialog.showModal(); dialog.querySelector<HTMLButtonElement>('[aria-label="Закрыть меню"]')?.focus();
    return () => {
      dialog.close(); document.body.style.overflow = bodyOverflow;
      if (main) { main.style.overflow = mainOverflow; main.scrollTop = top; }
      window.scrollTo(position.x, position.y);
      if (previous?.isConnected) previous.focus({ preventScroll: true });
      else document.querySelector<HTMLElement>('[data-menu-trigger]')?.focus({ preventScroll: true });
    };
  }, [open, content]);
  return <dialog className="z-mobile-nav" ref={ref} aria-label="Мобильная навигация" onKeyDown={containDialogTab} onCancel={event => { event.preventDefault(); close.current(); }}>
    {open && children}
  </dialog>;
}
