import { useEffect, useId, useRef, useState } from 'react';
import { SECTION_BODY_LIMIT, SECTION_HEADING_LIMIT, type TextSection } from './component-page';
import type { EventSession } from './useEventSession';

export function SectionInspector({ section, session, pageTitle, onRemove }: {
  section: TextSection;
  session: EventSession;
  pageTitle: string;
  onRemove: () => void;
}) {
  const id = useId();
  const form = useRef<HTMLFormElement>(null);
  const deleteAction = useRef<HTMLButtonElement>(null);
  const keepAction = useRef<HTMLButtonElement>(null);
  const [confirm, setConfirm] = useState(false);
  const draft = session.drafts.get(section.id);
  const text = draft ?? section;
  const index = session.sections.findIndex(item => item.id === section.id);
  const issue = session.sectionIssue?.id === section.id ? session.sectionIssue.issue : undefined;
  const textLimit = issue?.path.endsWith('/heading') ? SECTION_HEADING_LIMIT : SECTION_BODY_LIMIT;
  useEffect(() => {
    if (issue) form.current?.querySelector<HTMLElement>('[aria-invalid=true]')?.focus();
  }, [issue]);
  useEffect(() => { if (confirm) keepAction.current?.focus(); }, [confirm]);

  return <form className="ze-fields" ref={form} onSubmit={event => { event.preventDefault(); session.applySection(section); }}>
    <fieldset className="ze-inspector-inputs" disabled={session.locked || confirm}>
      <legend>Текстовая секция</legend>
      <p className="ze-note">Правки секции относятся к странице «{pageTitle}».</p>
      <label htmlFor={id + 'title'}>Заголовок секции <small>{text.heading.length}/{SECTION_HEADING_LIMIT}</small></label>
      <textarea id={id + 'title'} rows={2} value={text.heading} onChange={event => session.editSection(section, 'heading', event.target.value)}
        aria-invalid={issue?.path.endsWith('/heading') || undefined} aria-describedby={issue?.path.endsWith('/heading') ? id + 'error' : undefined} />
      <label htmlFor={id + 'body'}>Текст секции <small>{text.body.length}/{SECTION_BODY_LIMIT}</small></label>
      <textarea id={id + 'body'} rows={4} value={text.body} onChange={event => session.editSection(section, 'body', event.target.value)}
        aria-invalid={issue?.path.endsWith('/body') || undefined} aria-describedby={issue?.path.endsWith('/body') ? id + 'error' : undefined} />
      {issue && <p id={id + 'error'} role="alert">{issue.code === 'TEXT'
        ? `Введите от 1 до ${textLimit} символов обычного текста без переносов строк и угловых скобок.`
        : 'Проверьте введённые данные секции.'}</p>}
      <div className="zs-row">
        <button type="submit" className="z-button z-primary" disabled={!draft}>Применить</button>
        <button type="button" className="z-button" disabled={!draft} onClick={() => session.clearSectionDraft(section.id)}>Отменить</button>
      </div>
    </fieldset>
    <div className="ze-inspector-footer">
      <p className="ze-note" aria-live="polite">Секция {index + 1} из {session.sections.length}{draft ? ' · Есть черновик' : ''}</p>
      {!confirm ? <div className="zs-row">
        <button type="button" className="z-button" disabled={session.locked || index <= 0} onClick={() => { session.moveSection(section.id, -1); if (index === 1) form.current?.querySelector('textarea')?.focus(); }}>Секция выше</button>
        <button type="button" className="z-button" disabled={session.locked || index >= session.sections.length - 1} onClick={() => { session.moveSection(section.id, 1); if (index === session.sections.length - 2) form.current?.querySelector('textarea')?.focus(); }}>Секция ниже</button>
        <button ref={deleteAction} type="button" className="z-button" disabled={session.locked} onClick={() => setConfirm(true)}>Удалить секцию</button>
      </div> : <div role="group" aria-label="Подтверждение удаления" onKeyDown={event => {
        if (event.key !== 'Escape') return;
        event.stopPropagation();
        event.preventDefault();
        setConfirm(false);
        requestAnimationFrame(() => deleteAction.current?.focus());
      }}>
        <p>Удалить «{section.heading}»?{draft && ' Черновик этой секции будет удалён.'}</p>
        <div className="zs-row">
          <button ref={keepAction} type="button" className="z-button" onClick={() => {
            setConfirm(false); requestAnimationFrame(() => deleteAction.current?.focus());
          }}>Оставить секцию</button>
          <button type="button" className="z-button" disabled={session.locked} onClick={() => {
            if (session.removeSection(section.id)) onRemove();
          }}>Подтвердить удаление</button>
        </div>
      </div>}
    </div>
  </form>;
}
