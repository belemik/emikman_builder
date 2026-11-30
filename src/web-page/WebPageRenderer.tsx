import { useId } from 'react';
import { PageSections } from './PageSections';
import type { EditableWebPage } from './component-page';
import { assetUrl } from '../runtime';
import { WEB_PAGE_ASSETS } from './contract';

export function WebPageRenderer({ page, selectedSection, onSelectSection, resolveAsset = assetUrl, standalone = false }: {
  page: EditableWebPage;
  selectedSection?: string | null;
  onSelectSection?: (id: string, trigger?: HTMLElement) => void;
  resolveAsset?: typeof assetUrl;
  standalone?: boolean;
}) {
  const HeroHeading = standalone ? 'h1' : 'h3';
  const ProgramHeading = standalone ? 'h2' : 'h4';
  const instance = useId();
  const programId = `web-page-${instance}-${page.program.id}`;
  const { hero, program } = page;

  return <article className="zwp-page">
    <header className="zwp-hero" data-layout={hero.layout}>
      <div>
        <HeroHeading>{hero.heading}</HeroHeading>
        <p>{hero.body.text}</p>
        <a className="zwp-cta" href={'#' + programId}>{hero.cta.label}</a>
      </div>
      <div className="zwp-poster"><img src={resolveAsset(WEB_PAGE_ASSETS[hero.image.assetId])} alt={hero.image.alt} width={72} height={72} /></div>
    </header>
    <section id={programId} className="zwp-program" tabIndex={-1}>
      <ProgramHeading>{program.heading}</ProgramHeading>
      <ul>{program.items.map(({ text }, index) => <li key={index}>{text}</li>)}</ul>
    </section>
    {page.version === '0.2' && <PageSections sections={page.sections} selected={selectedSection} onSelect={onSelectSection} />}
  </article>;
}
