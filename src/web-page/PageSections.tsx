import type { TextSection } from './component-page';

export function PageSections({ sections, selected, onSelect }: {
  sections: readonly TextSection[];
  selected?: string | null;
  onSelect?: (id: string, trigger?: HTMLElement) => void;
}) {
  return sections.map((section, index) => <section key={section.id} className="zwp-program zwp-text-section"
    data-section-id={section.id} data-selected={selected === section.id} onClick={event => {
      if (!onSelect) return;
      event.stopPropagation();
      const trigger = event.target instanceof Element ? event.target.closest('button') : null;
      onSelect(section.id, trigger ?? undefined);
    }}>
    <h4>{onSelect ? <button type="button" aria-pressed={selected === section.id}
      aria-description={`Текстовая секция ${index + 1} из ${sections.length}`}>{section.heading}</button> : section.heading}</h4>
    <p>{section.body}</p>
  </section>);
}
