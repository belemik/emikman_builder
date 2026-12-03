import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { WebPageRenderer } from './WebPageRenderer';
import { SECTION_LIMIT } from './component-page';
import { SectionInspector } from './SectionInspector';
import type { EventSession as Session } from './useEventSession';
import { Glyph, PanelHeading, Status } from '../studio/Controls';
import { ThemeSelect } from '../studio/Theme';
import { Modal } from '../workspace/Overlays';
import { WebPageLayers, layers, sectionLayer, type Layer, type SharedLayer } from './WebPageLayers';
import { ShellHeader, ShellSidebar, useNarrow, useResizeFocus } from '../workspace/Navigation';

export { useEventSession } from './useEventSession';

const widths = { Desktop: 1080, Tablet: 768, Mobile: 390 };
type Device = keyof typeof widths | 'Custom';
const deviceIcons = { Desktop: 'desktop', Tablet: 'tablet', Mobile: 'mobile', Custom: 'ruler' } as const;

function CustomWidth({ width, onWidth }: { width: number; onWidth: (value: number) => void }) {
  const [draft, setDraft] = useState(String(width));
  return <form className="ze-custom" onSubmit={event => {
    event.preventDefault();
    const value = Number(draft);
    if (Number.isInteger(value) && value >= 320 && value <= 1920) onWidth(value);
  }}>
    <label>Ширина <input aria-label="Ширина Custom в пикселях" type="number" min={320} max={1920} step={1}
      required value={draft} onChange={event => setDraft(event.target.value)} /> px</label>
    <button className="z-button" type="submit" disabled={String(width) === draft}>Задать</button>
  </form>;
}
function Inspector({ layer, session, onPreview }: { layer: Layer | null; session: Session; onPreview?: () => void }) {
  const id = useId();
  const form = useRef<HTMLFormElement>(null);
  const previewAction = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (session.issue) form.current?.querySelector<HTMLTextAreaElement>('[aria-invalid=true]')?.focus();
  }, [session.issue]);
  if (!layer || !session.accepted.valid) return <p className="ze-empty">Выберите блок на холсте или в списке слоёв.</p>;
  const page = session.accepted.value;
  if (layer === 'program' || layer === 'image' || layer === 'cta') {
    const details: [string, string][] = layer === 'program' ? page.program.items.map((item, i) => [String(i + 1), item.text])
      : layer === 'image' ? [['Ассет', page.hero.image.assetId], ['Альтернативный текст', page.hero.image.alt]] : [['Подпись', page.hero.cta.label], ['Цель', '#' + page.hero.cta.targetId]];
    return <div className="ze-inspector-content"><h3>{layers.find(row => row.id === layer)?.title}</h3><p className="zs-kicker">Только просмотр</p><dl className="ze-props">{details.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl></div>;
  }
  const { issue } = session;
  const mobileStatus = session.dirty ? 'Есть черновик. В Preview видны применённые правки.' : session.feedback;
  return <form ref={form} onSubmit={event => {
    if (session.apply(event)) previewAction.current?.focus();
  }} className="ze-fields" data-property={layer}>
    <div className="ze-inspector-inputs">
      <div className="ze-inspector-title"><span className="ze-node"><Glyph name="layers" /></span><div><h3>Hero</h3><small>{layer === 'heading' ? 'Заголовок' : layer === 'body' ? 'Основной текст' : 'Первый экран'}</small></div></div>
      <label htmlFor={id + 'heading'}>Заголовок <small>{session.heading.length}/100</small></label>
      <textarea rows={2} id={id + 'heading'} value={session.heading} onChange={e => session.editHeading(e.target.value)}
        aria-invalid={issue?.path === '/hero/heading' || undefined} aria-describedby={issue?.path === '/hero/heading' ? id + 'error' : undefined} />
      <label htmlFor={id + 'body'}>Основной текст <small>{session.body.length}/500</small></label>
      <textarea rows={4} id={id + 'body'} value={session.body} onChange={e => session.editBody(e.target.value)}
        aria-invalid={issue?.path === '/hero/body/text' || undefined} aria-describedby={issue?.path === '/hero/body/text' ? id + 'error' : undefined} />
      {issue && <p id={id + 'error'} role="alert"><code>{issue.path || '/'}</code><br/>{issue.message}</p>}
    </div>
    <div className="ze-inspector-footer"><div className="zs-row">
      <button type="submit" className="z-button z-primary" disabled={!session.dirty}>Применить</button>
      <button type="button" className="z-button" disabled={!session.dirty} onClick={() => {
        session.cancel();
        form.current?.querySelector<HTMLTextAreaElement>(layer === 'body' ? 'textarea:last-of-type' : 'textarea')?.focus();
      }}>Отменить</button>
      {onPreview && <button ref={previewAction} type="button" className="z-button" aria-label="Открыть Preview" onClick={onPreview}>Preview</button>}
    </div>
    <p className="ze-note" role={onPreview ? 'status' : undefined}>{onPreview ? mobileStatus : 'Правки действуют в текущей сессии.'}</p></div>
  </form>;
}

export type SharedPageChrome = {
  render: (layer: SharedLayer, select?: (trigger: HTMLElement) => void) => ReactNode;
  inspect: (layer: SharedLayer) => ReactNode;
};

export function WebPageEditor({ session, onBack, storageControls, projectLabel, shared, initialPreview = false, initialSelection, onSelectionChange, onPreviewChange, pageTitle = 'Страница события' }: {
  session: Session; onBack: () => void; storageControls?: ReactNode; pageTitle?: string; projectLabel?: string; shared?: SharedPageChrome; initialPreview?: boolean; initialSelection?: Layer | null; onSelectionChange?: (layer: Layer) => void;
  onPreviewChange?: () => void;
}) {
  const narrow = useNarrow();
  const [device, setDevice] = useState<Device>(() => window.innerWidth < 550 ? 'Mobile' : window.innerWidth <= 800 ? 'Tablet' : 'Desktop');
  const [preview, setPreview] = useState(initialPreview);
  function changePreview(value: boolean) {
    onPreviewChange?.();
    setPreview(value);
  }
  const [customWidth, setCustomWidth] = useState(1024);
  const [zoom, setZoom] = useState('fit');
  const [available, setAvailable] = useState(0);
  const [selected, setSelected] = useState<Layer | null>(initialSelection ?? (session.dirty ? 'hero' : null));
  const [panel, setPanel] = useState<'layers' | 'inspector' | null>(null);
  const stage = useRef<HTMLDivElement>(null);
  const paper = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const attachMobileTools = useResizeFocus<HTMLDivElement>(!narrow, title);
  const inspectorTitle = useRef<HTMLHeadingElement>(null);
  const inspectorTrigger = useRef<HTMLButtonElement>(null);
  const layersTrigger = useRef<HTMLButtonElement>(null);
  const attachDesktopLayers = useResizeFocus(narrow, layersTrigger);
  const attachDesktopInspector = useResizeFocus(narrow, inspectorTrigger);
  const previewTrigger = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLElement>(null);
  const shell = useRef<HTMLElement>(null);
  const width = device === 'Custom' ? customWidth : widths[device];
  const scale = zoom === 'fit' ? Math.min(1, available / width) : Number(zoom);
  const { accepted } = session;
  const activeSection = session.sections.find(item => sectionLayer(item.id) === selected);
  const activeLayer = selected?.startsWith('section:') && !activeSection ? null : selected;
  useEffect(() => { title.current?.focus(); }, []);
  useEffect(() => { if (!narrow) setPanel(null); }, [narrow]);
  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    const element = shell.current;
    if (!panel || !viewport || !element) return;
    // Mobile keyboards can shrink the visual viewport while the layout viewport stays tall.
    const positionSheet = () => {
      const bottom = Math.max(0, document.documentElement.clientHeight - viewport.height - viewport.offsetTop);
      element.style.setProperty('--ze-sheet-bottom', bottom + 'px');
      element.style.setProperty('--ze-visible-height', viewport.height + 'px');
    };
    positionSheet();
    viewport.addEventListener('resize', positionSheet);
    viewport.addEventListener('scroll', positionSheet);
    return () => {
      viewport.removeEventListener('resize', positionSheet);
      viewport.removeEventListener('scroll', positionSheet);
    };
  }, [panel]);
  useLayoutEffect(() => {
    const element = stage.current;
    if (!element) return;
    const styles = getComputedStyle(element);
    setAvailable(element.clientWidth - parseFloat(styles.paddingLeft) - parseFloat(styles.paddingRight));
    const observer = new ResizeObserver(([entry]) => setAvailable(entry.contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, [accepted.valid, preview, narrow]);
  function select(layer: Layer, reveal = false, trigger?: HTMLElement) {
    setSelected(layer);
    onSelectionChange?.(layer);
    if (narrow) {
      returnFocus.current = trigger ?? inspectorTrigger.current;
      setPanel('inspector');
    }
    else inspectorTitle.current?.focus({ preventScroll: true });
    if (reveal) {
      const selector = layer.startsWith('section:')
        ? '[data-section-id="' + CSS.escape(layer.slice(8)) + '"]'
        : layers.find(row => row.id === layer)?.selector ?? '[data-site-shell=' + layer + ']';
      paper.current?.querySelector(selector)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }
  const status = session.pending ? 'Есть черновик' : session.feedback;
  const tree = <>
    {session.components && <div className="ze-section-actions"><button type="button" className="z-button"
      disabled={session.locked || session.sections.length >= SECTION_LIMIT} onClick={() => {
        const id = session.addSection();
        if (id) select(sectionLayer(id));
      }}><Glyph name="plus" />Добавить секцию «Текст»</button></div>}
    <WebPageLayers pageTitle={pageTitle} selected={activeLayer} onSelect={layer => select(layer, true)}
      sections={session.sections} draftSections={session.drafts} shared={!!shared} />
  </>;
  function properties(onPreview?: () => void) {
    if (selected === 'site-header' || selected === 'site-footer') {
      return shared ? shared.inspect(selected) : <Inspector session={session} layer={null} onPreview={onPreview} />;
    }
    if (activeSection) return <SectionInspector key={activeSection.id} section={activeSection} session={session}
      pageTitle={pageTitle} onRemove={() => select('program', true)} />;
    return <Inspector session={session} layer={activeLayer} onPreview={onPreview} />;
  }
  return <main ref={shell} className="ze-shell" data-preview={preview}>
    <ShellHeader className="ze-toolbar" identity={<>
      <button type="button" onClick={onBack} className="z-button zs-shell-icon" aria-label="К Workspace"><Glyph name="back" /></button>
      <div className="ze-identity">
        <small title={projectLabel}>{storageControls ? (projectLabel ?? 'Синтетический режим') : 'Открытые мастерские · Шаблон'}</small>
        <h1 ref={title} tabIndex={-1} title={pageTitle}>{pageTitle}</h1>
      </div>
      {!storageControls && <Status tone={session.dirty ? 'draft' : session.feedback === 'Применено в сессии' ? 'ok' : 'neutral'}>{status}</Status>}
    </>} context={
      <div className="zs-switch ze-devices" role="group" aria-label="Размер страницы">{(Object.keys(deviceIcons) as Device[]).map(value =>
        <button key={value} type="button" aria-label={value} title={value} aria-pressed={device === value} onClick={() => setDevice(value)}><Glyph name={deviceIcons[value]} /></button>)}</div>
    } theme={<ThemeSelect />} actions={
      <button ref={previewTrigger} className="z-button ze-preview-action" onClick={() => changePreview(!preview)} aria-label={preview ? 'В редактор' : 'Preview'}><Glyph name={preview ? 'back' : 'eye'} /><span>{preview ? 'В редактор' : 'Preview'}</span></button>
    } />
    {storageControls}
    {session.components && !preview && <div className="ze-history" role="group" aria-label="История действий страницы">
      <button type="button" className="z-button" disabled={!session.canUndo} onClick={() => session.travel('undo')}>Undo</button>
      <button type="button" className="z-button" disabled={!session.canRedo} onClick={() => session.travel('redo')}>Redo</button>
      <span aria-live="polite">{session.pending ? 'Примените или отмените черновики' : session.feedback}</span>
    </div>}
    {!accepted.valid ? <p role="alert">{accepted.issue.path} · {accepted.issue.message}</p> : <div className="ze-layout">
      {!preview && !narrow && <ShellSidebar ref={attachDesktopLayers} label="Слои" className="ze-side"><PanelHeading icon="layers">Слои</PanelHeading>{tree}</ShellSidebar>}
      <section className="ze-stage" aria-label={preview ? 'Preview WebPage' : 'Canvas WebPage'}>
        <div className="ze-stagebar"><span><Glyph name={preview ? 'eye' : 'window'} />{preview ? 'Preview' : 'Canvas'}{preview && session.pending && <small>{storageControls ? 'Применённая версия' : 'Подтверждённая версия'}</small>}</span>
          <label>Масштаб <select value={zoom} onChange={e => setZoom(e.target.value)} aria-label="Масштаб"><option value="fit">Вписать</option>{[0.5, 0.75, 1].map(z => <option key={z} value={z}>{z * 100}%</option>)}</select></label></div>
        {device === 'Custom' && <CustomWidth width={customWidth} onWidth={setCustomWidth} />}
        <div className="ze-scroll" ref={stage}><div className="ze-workarea" style={{ width: Math.max(available, width * scale) }}>
          <div className="ze-paper-label"><span>{device}</span><code>{width} px · {Math.round(scale * 100)}%</code></div>
          <div ref={paper} className={'zwp-viewport' + (shared ? ' site-shell-paper' : '')} data-viewport={device} data-selection={preview ? undefined : activeLayer}
            style={{ width, zoom: scale || 1 }} onClick={event => {
              if (preview || !(event.target instanceof Element)) return;
              if (event.target.closest('a')) event.preventDefault();
              const target = event.target;
              const part = target.closest('[data-site-shell]')?.getAttribute('data-site-shell');
              if (shared && (part === 'site-header' || part === 'site-footer')) {
                if (!target.closest('button,a')) select(part);
                return;
              }
              const hit = layers.find(row => row.id !== 'hero' && target.closest(row.selector));
              select(hit?.id ?? 'hero');
            }}>{shared?.render('site-header', preview ? undefined : trigger => select('site-header', false, trigger))}
            <WebPageRenderer page={accepted.value} selectedSection={preview ? undefined : activeSection?.id}
              onSelectSection={preview ? undefined : (id, trigger) => select(sectionLayer(id), false, trigger)} />
            {shared?.render('site-footer', preview ? undefined : trigger => select('site-footer', false, trigger))}</div></div></div>
        {narrow && !preview && <div ref={attachMobileTools} className="ze-mobile-tools"><button ref={layersTrigger} aria-haspopup="dialog" onClick={e => {
          returnFocus.current = e.currentTarget; setPanel('layers');
        }}><Glyph name="layers" />Слои</button>
          <button ref={inspectorTrigger} aria-haspopup="dialog" onClick={e => {
            returnFocus.current = e.currentTarget; setPanel('inspector');
          }}><Glyph name="controls" />Inspector</button></div>}
      </section>
      {!preview && !narrow && <aside ref={attachDesktopInspector} className="ze-side ze-right" aria-label="Inspector WebPage"><h2 ref={inspectorTitle} tabIndex={-1} className="zs-panel-heading"><Glyph name="controls" />Inspector</h2>{properties()}</aside>}
    </div>}
    <Modal key={panel === 'layers' ? 'layers' : 'inspector'} title={panel === 'layers' ? 'Слои' : 'Inspector'}
      open={narrow && !!panel} onClose={() => setPanel(null)} dismissLabel="На холст" returnFocusRef={returnFocus} returnFocusFallbackRef={title}>
      {panel === 'layers' ? tree : properties(() => {
        returnFocus.current = previewTrigger.current;
        setPanel(null); changePreview(true);
      })}</Modal>
  </main>;
}
