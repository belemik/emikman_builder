import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import eventTemplate from '../../tests/fixtures/web-page/event.valid.json';
import type { WebPageV01 } from './contract';
import {
  componentPage, SECTION_KIND, SECTION_LIMIT, validateEditablePage,
  type EditableWebPage, type TextSection,
} from './component-page';
import type { WebPageIssue } from './validate';

type TextDraft = Pick<TextSection, 'heading' | 'body'>;
export type PageDraft = Readonly<{ hero?: TextDraft; sections: readonly (TextDraft & { id: string })[] }>;
export type ConfirmedHeading = Readonly<{ revisionId: string; before: string; after: string }>;
type Storage = {
  onApply: (page: EditableWebPage, draft: PageDraft | null) => void;
  onDraftChange: (draft: PageDraft | null) => void;
  locked: boolean;
  savedVersion: EditableWebPage['version'];
  confirmedHeading?: ConfirmedHeading;
};

const heroText = (page: EditableWebPage): TextDraft => ({ heading: page.hero.heading, body: page.hero.body.text });
const sectionsOf = (page: EditableWebPage) => page.version === '0.2' ? page.sections : [];
const differs = (a: TextDraft, b: TextDraft) => a.heading !== b.heading || a.body !== b.body;
export function syncConfirmedHeading<T extends EditableWebPage | TextDraft>(value: T, heading: ConfirmedHeading): T {
  if ('hero' in value) {
    return value.hero.heading === heading.before ? { ...value, hero: { ...value.hero, heading: heading.after } } : value;
  }
  return value.heading === heading.before ? { ...value, heading: heading.after } : value;
}
export function rebaseConfirmedHeading(page: EditableWebPage, heading: ConfirmedHeading) {
  const next = syncConfirmedHeading(page, heading);
  return next === page || validateEditablePage(JSON.stringify(next)).valid ? next : page;
}
function pageDraft(hero: TextDraft | undefined, drafts: ReadonlyMap<string, TextDraft>): PageDraft | null {
  if (!hero && drafts.size === 0) return null;
  return { ...(hero ? { hero } : {}), sections: Array.from(drafts, ([id, text]) => ({ id, ...text })) };
}

export function useEventSession(initial: EditableWebPage = eventTemplate as WebPageV01, storage?: Storage) {
  const [accepted, setAccepted] = useState(() => validateEditablePage(JSON.stringify(initial)));
  const [heroDraft, setHeroDraft] = useState<TextDraft>();
  const [drafts, setDrafts] = useState<ReadonlyMap<string, TextDraft>>(() => new Map());
  const [issue, setIssue] = useState<WebPageIssue>();
  const [sectionIssue, setSectionIssue] = useState<{ id: string; issue: WebPageIssue }>();
  const [feedback, setFeedback] = useState('Локальный шаблон');
  const [past, setPast] = useState<readonly EditableWebPage[]>([]);
  const [future, setFuture] = useState<readonly EditableWebPage[]>([]);
  const page = accepted.valid ? accepted.value : undefined;
  const sections = page ? sectionsOf(page) : [];
  const hero = heroDraft ?? (page ? heroText(page) : heroText(initial));
  const dirty = !!page && differs(hero, heroText(page));
  const pending = !!page && (heroDraft !== undefined || drafts.size > 0);
  const locked = storage?.locked;
  const confirmedHeading = storage?.confirmedHeading;
  const seenHeading = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (!confirmedHeading || seenHeading.current === confirmedHeading.revisionId || !page) return;
    seenHeading.current = confirmedHeading.revisionId;
    const next = rebaseConfirmedHeading(page, confirmedHeading);
    if (next !== page) {
      setAccepted(validateEditablePage(JSON.stringify(next)));
      if (heroDraft) setHeroDraft(syncConfirmedHeading(heroDraft, confirmedHeading));
    }
    // Keep earlier local edits undoable without undoing the separately saved heading.
    setPast(previous => previous.map(item => rebaseConfirmedHeading(item, confirmedHeading)));
    setFuture(previous => previous.map(item => rebaseConfirmedHeading(item, confirmedHeading)));
  }, [confirmedHeading, heroDraft, page]);

  function commit(next: EditableWebPage, nextHero: TextDraft | undefined, nextDrafts: ReadonlyMap<string, TextDraft>) {
    if (locked || !page) return false;
    const candidate = validateEditablePage(JSON.stringify(next));
    if (!candidate.valid) return candidate.issue;
    if (JSON.stringify(page) === JSON.stringify(candidate.value)) return false;
    setAccepted(candidate);
    if (!nextHero) setHeroDraft(undefined);
    setDrafts(nextDrafts);
    setPast([...past.slice(-49), page]); setFuture([]);
    setFeedback('Применено в сессии');
    storage?.onApply(candidate.value, pageDraft(nextHero, nextDrafts));
    return true;
  }

  function apply(event: FormEvent) {
    event.preventDefault();
    if (!page || !dirty) return false;
    const result = commit({ ...page, hero: { ...page.hero, heading: hero.heading, body: { text: hero.body } } }, undefined, drafts);
    if (typeof result === 'object') setIssue(result);
    if (result === true) { setHeroDraft(undefined); setIssue(undefined); }
    return result === true;
  }

  function cancel() {
    if (locked || !page) return;
    setHeroDraft(undefined); setIssue(undefined); setFeedback('Черновик отменён');
    storage?.onDraftChange(pageDraft(undefined, drafts));
  }

  function edit(value: string, field: keyof TextDraft) {
    if (locked || !page) return;
    const next = { ...hero, [field]: value };
    const draft = differs(next, heroText(page)) ? next : undefined;
    setHeroDraft(draft); setIssue(undefined);
    storage?.onDraftChange(pageDraft(draft, drafts));
  }

  function changeSections(next: readonly TextSection[], nextDrafts = drafts) {
    return page && storage ? commit({ ...componentPage(page), sections: next }, heroDraft, nextDrafts) : false;
  }

  function addSection() {
    if (!page || locked || !storage || sections.length >= SECTION_LIMIT) return null;
    const id = 'text-' + crypto.randomUUID().replaceAll('-', '');
    const heading = 'Текстовая секция';
    const result = changeSections([...sections, { id, kind: SECTION_KIND, heading, body: 'Добавьте текст секции.' }]);
    if (typeof result === 'object') setFeedback('Секция не добавлена. ' + result.message);
    return result === true ? id : null;
  }

  function editSection(section: TextSection, field: keyof TextDraft, value: string) {
    if (locked || !page) return;
    const next = new Map(drafts);
    const text = { ...(drafts.get(section.id) ?? { heading: section.heading, body: section.body }), [field]: value };
    if (differs(text, section)) next.set(section.id, text); else next.delete(section.id);
    setDrafts(next);
    setSectionIssue(undefined);
    storage?.onDraftChange(pageDraft(heroDraft, next));
  }

  function clearSectionDraft(id: string) {
    if (locked || !page) return;
    const next = new Map(drafts);
    next.delete(id);
    setDrafts(next);
    setSectionIssue(undefined);
    storage?.onDraftChange(pageDraft(heroDraft, next));
  }

  function applySection(section: TextSection) {
    const draft = drafts.get(section.id);
    if (!draft) return;
    const nextDrafts = new Map(drafts);
    nextDrafts.delete(section.id);
    const result = changeSections(sections.map(item => item.id === section.id ? { ...item, ...draft } : item), nextDrafts);
    if (typeof result === 'object') setSectionIssue({ id: section.id, issue: result });
    else if (result) setSectionIssue(undefined);
  }

  function moveSection(id: string, direction: -1 | 1) {
    const index = sections.findIndex(section => section.id === id);
    const position = index + direction;
    if (index < 0 || position < 0 || position >= sections.length) return;
    const next = [...sections];
    [next[index], next[position]] = [next[position], next[index]];
    const result = changeSections(next);
    if (result === true) setSectionIssue(undefined);
  }

  function removeSection(id: string) {
    const nextDrafts = new Map(drafts);
    nextDrafts.delete(id);
    const result = changeSections(sections.filter(section => section.id !== id), nextDrafts);
    if (result === true) setSectionIssue(undefined);
    return result === true;
  }

  function travel(direction: 'undo' | 'redo') {
    if (!page || pending || locked) return;
    const target = direction === 'undo' ? past.at(-1) : future[0];
    if (!target) return;
    // A persisted v0.2 may undo its first section while retaining its confirmed contract version.
    const next = storage?.savedVersion === '0.2' ? componentPage(target) : target;
    const candidate = validateEditablePage(JSON.stringify(next));
    if (!candidate.valid) return;
    if (direction === 'undo') { setPast(past.slice(0, -1)); setFuture([page, ...future]); }
    else { setPast([...past, page]); setFuture(future.slice(1)); }
    setAccepted(candidate); setHeroDraft(undefined); setDrafts(new Map());
    setIssue(undefined); setSectionIssue(undefined); setFeedback(direction === 'undo' ? 'Действие отменено' : 'Действие повторено');
    storage?.onApply(candidate.value, null);
  }

  return { accepted, heading: hero.heading, body: hero.body, issue, dirty, pending, feedback, apply, cancel, locked,
    editHeading: (value: string) => edit(value, 'heading'), editBody: (value: string) => edit(value, 'body'),
    sections, sectionIssue, drafts, addSection, editSection, clearSectionDraft, applySection, moveSection, removeSection,
    components: !!storage, canUndo: !!past.length && !pending && !locked, canRedo: !!future.length && !pending && !locked, travel };
}

export type EventSession = ReturnType<typeof useEventSession>;
