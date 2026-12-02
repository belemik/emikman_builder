import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { BrandMark, Glyph } from '../../src/studio/Controls';
import { ThemeSelect } from '../../src/studio/Theme';
import type { WebPageDocumentSummary } from '../../src/projects/web-page-repository.dto';
import { Modal } from '../../src/workspace/Overlays';

export type LibraryPreferences = {
  query: string;
  view: 'grid' | 'list';
};
export type ProjectLibrarySource = { kind: 'idle' | 'loading' | 'error' } |
  { kind: 'ready'; documents: readonly WebPageDocumentSummary[]; truncated: boolean };

const pagesWord = (count: number) => {
  const plural = new Intl.PluralRules('ru').select(count);
  return count + ' ' + (plural === 'one' ? 'страница' : plural === 'few' ? 'страницы' : 'страниц');
};

export function ProjectLibrary({ source, groups, preferences, onPreferences, blocked, createBlocked, currentId, currentTitle, projectName,
  hasLocalWork, onOpen, onResume, onCloseProject, onCreate, onRefresh, actions, children }: {
  source: ProjectLibrarySource;
  groups: ReadonlyMap<string, readonly WebPageDocumentSummary[]>;
  preferences: LibraryPreferences;
  onPreferences: (value: LibraryPreferences) => void;
  blocked: boolean;
  createBlocked: boolean;
  currentId?: string;
  currentTitle?: string;
  projectName?: string;
  hasLocalWork: boolean;
  onOpen: (page: WebPageDocumentSummary) => void;
  onResume: () => void;
  onCloseProject: () => void;
  onCreate: (name: string) => boolean;
  onRefresh: () => void;
  actions: ReactNode;
  children: ReactNode;
}) {
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [nameError, setNameError] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const projectNameInput = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const label = useId();
  useEffect(() => { title.current?.focus(); }, []);
  useEffect(() => {
    if (!creating) return;
    const frame = requestAnimationFrame(() => projectNameInput.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [creating]);
  const query = preferences.query.trim().toLocaleLowerCase('ru');
  const confirmed = source.kind === 'ready';
  const cards = confirmed ? [...groups].filter(([,pages]) =>
    pages.some(page => page.title.toLocaleLowerCase('ru').includes(query))) : [];
  function newProject(event: FormEvent) {
    event.preventDefault();
    if (createBlocked) return;
    if (!onCreate(name.trim())) { setNameError(true); return; }
    setCreating(false); setName('');
  }
  return <div className="live-project-library" onKeyDown={event => {
    if (event.key === '/' && !(event.target instanceof HTMLInputElement) && !(event.target instanceof HTMLTextAreaElement) && !creating) {
      event.preventDefault(); search.current?.focus();
    }
  }}>
    <aside className="live-library-rail" aria-label="Workspace">
      <div><BrandMark /><strong>ЗАРЯ</strong><small>Workspace</small></div>
      <span aria-current="page"><Glyph name="grid" />Мои проекты</span>
    </aside>
    <div className="live-library-content">
      <header className="live-library-bar">
        <div><BrandMark /><strong>Workspace</strong><span>/ Мои проекты</span></div>
        <ThemeSelect />
        <button ref={trigger} className="z-button z-primary" type="button" disabled={createBlocked}
          onClick={() => { setCreating(true); setNameError(false); }}><Glyph name="plus" />Создать проект</button>
      </header>
      <main className="live-library-main" aria-labelledby={label}>
        <h1 id={label} ref={title} tabIndex={-1}>Мои проекты</h1>
        {currentId && <section className="live-library-return" aria-label="Открытая Studio">
          <div>{projectName && <strong>Проект: {projectName}</strong>}{currentTitle && <p>Страница: {currentTitle}</p>}
            <p>{hasLocalWork ? 'Открытый проект: правки и незавершённые действия остаются в этой вкладке.' : 'Проект открыт в Studio.'}</p></div>
          <div className="zs-row">
            <button type="button" className="z-button" onClick={onResume}>Продолжить в Studio</button>
            <button type="button" className="z-button" disabled={blocked} onClick={onCloseProject}>Закрыть проект в Studio</button>
          </div>
        </section>}
        <div className="live-library-tools">
          <label><span>Поиск по названиям страниц</span><input ref={search} type="search" value={preferences.query}
            onChange={event=>onPreferences({...preferences,query:event.target.value})} placeholder="Найти проект" /></label>
          <div className="zs-switch" role="group" aria-label="Вид библиотеки">
            <button type="button" aria-label="Плитка" aria-pressed={preferences.view==='grid'} onClick={()=>onPreferences({...preferences,view:'grid'})}><Glyph name="grid"/></button>
            <button type="button" aria-label="Список" aria-pressed={preferences.view==='list'} onClick={()=>onPreferences({...preferences,view:'list'})}><Glyph name="list"/></button>
          </div>
          <button className="z-button" type="button" disabled={blocked || source.kind==='loading'} onClick={onRefresh}>Обновить список</button>
        </div>
        <section className="live-library-results" aria-label="Проекты владельца" aria-busy={source.kind==='loading'}>
          <p role="status">{source.kind==='loading' ? 'Загружаем проекты…' : confirmed ? 'Проектов в выдаче: '+cards.length : ''}</p>
          {source.kind==='error' && <p role="alert">Не удалось загрузить проекты. Повторите чтение или войдите снова.</p>}
          {confirmed && source.truncated && <p className="live-library-limit">Доступна часть списка. Поиск работает по загруженным страницам; точное количество страниц в карточке скрыто.</p>}
          {confirmed && !cards.length && <p>{query ? 'По этому запросу проектов в выдаче нет.' : 'У вас пока нет проектов.'}</p>}
          <div className="live-library-cards" data-view={preferences.view}>
            {cards.map(([id,pages]) => {
              const page=pages[0];
              return <article key={id} className="live-library-card">
                <div className="live-library-cover" aria-hidden="true"><span className="live-library-cover-frame"><Glyph name="window"/></span></div>
                <div className="live-library-card-body"><h2>{page.title}</h2>
                  <p>Сайт{confirmed && !source.truncated ? ' · '+pagesWord(pages.length) : ''}</p>
                  <button type="button" className="z-button" disabled={blocked && id!==currentId}
                    aria-label={(id===currentId?'Продолжить проект ':'Открыть проект ')+page.title}
                    onClick={id===currentId?onResume:()=>onOpen(page)}>{id===currentId?'Продолжить':'Открыть в Studio'}<Glyph name="forward"/></button>
                </div>
              </article>;
            })}
          </div>
        </section>
        <div className="zs-row live-library-actions">{actions}</div>
        {children}
      </main>
    </div>
    <Modal title="Создать проект" open={creating} onClose={()=>setCreating(false)} dismissLabel="Отмена" returnFocusRef={trigger}>
      <form className="z-modal-body live-library-form" onSubmit={newProject}>
        <label htmlFor={label+'-project-name'}>Название первой страницы</label>
        <input ref={projectNameInput} id={label+'-project-name'} value={name} required maxLength={100} aria-invalid={nameError || undefined}
          aria-describedby={nameError ? label+'-name-error' : undefined}
          onChange={event=>{setName(event.target.value);setNameError(false);}} />
        {nameError && <p id={label+'-name-error'} role="alert">Введите заголовок обычным текстом длиной до 100 символов.</p>}
        <button type="submit" className="z-button z-primary" disabled={createBlocked}>Создать</button>
      </form>
    </Modal>
  </div>;
}
