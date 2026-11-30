import { useState, type KeyboardEvent } from 'react';
import type { TextSection } from './component-page';
import { Glyph } from '../studio/Controls';

export const layers = [
  { id: 'hero', title: 'Hero', icon: 'layers', selector: '.zwp-hero' },
  { id: 'heading', title: 'Заголовок', icon: 'type', selector: '.zwp-hero h3' },
  { id: 'body', title: 'Текст', icon: 'type', selector: '.zwp-hero p' },
  { id: 'image', title: 'Знак мероприятия', icon: 'grid', selector: '.zwp-poster' },
  { id: 'cta', title: 'Кнопка', icon: 'window', selector: '.zwp-cta' },
  { id: 'program', title: 'Программа', icon: 'list', selector: '.zwp-program:not(.zwp-text-section)' },
] as const;
export type SharedLayer = 'site-header' | 'site-footer';
export type Layer = typeof layers[number]['id'] | SharedLayer | `section:${string}`;
export const sectionLayer = (id: string): `section:${string}` => `section:${id}`;

export function WebPageLayers({ selected, onSelect, shared, sections = [], draftSections, pageTitle = 'Страница события' }: { pageTitle?: string; shared?: boolean; sections?: readonly TextSection[]; draftSections?: ReadonlyMap<string, unknown>; selected: Layer | null; onSelect: (layer: Layer) => void }) {
  const [expanded, setExpanded] = useState(true);
  function moveFocus(event: KeyboardEvent<HTMLElement>) {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[aria-pressed]'));
    const index = rows.indexOf(event.target as HTMLButtonElement);
    if (index < 0) return;
    event.preventDefault();
    let next = index + (event.key === 'ArrowDown' ? 1 : -1);
    if (event.key === 'Home') next = 0;
    if (event.key === 'End') next = rows.length - 1;
    rows[Math.max(0, Math.min(next, rows.length - 1))].focus();
  }
  const row = (layer: { icon: typeof layers[number]['icon']; id: Layer; title: string; description?: string }) => <button type="button" aria-pressed={selected === layer.id}
    aria-description={layer.description}
    onClick={() => onSelect(layer.id)}><Glyph name={layer.icon} />{layer.title}</button>;
  return <nav onKeyDown={moveFocus} aria-label="Слои страницы" className="ze-tree">
    <div><Glyph name="page" /><span title={pageTitle}>{pageTitle}</span></div>
    <ul>{shared && <li>{row({ id: 'site-header', title: 'Header', icon: 'layers' })}</li>}<li><div className="ze-tree-branch">{row(layers[0])}
      <button type="button" className="ze-expand" aria-expanded={expanded} aria-label="Дочерние слои Hero"
        onClick={() => setExpanded(!expanded)}><Glyph name="back" /></button></div>
      {expanded && <ul>{layers.slice(1,-1).map(layer => <li key={layer.id} data-child="true">{row(layer)}</li>)}</ul>}
    </li><li>{row(layers[layers.length - 1])}</li>
      {sections.map((section, index) => <li key={section.id}>{row({
        id: sectionLayer(section.id), title: section.heading, icon: 'type',
        description: `Текстовая секция ${index + 1} из ${sections.length}`,
      })}
        {draftSections?.has(section.id) && <small>Черновик</small>}</li>)}
      {shared && <li>{row({ id: 'site-footer', title: 'Footer', icon: 'layers' })}</li>}</ul>
  </nav>;
}
