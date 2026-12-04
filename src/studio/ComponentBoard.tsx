import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import fixture from '../../design-system/examples/renderer.v3.json';
import variantMatrix from '../../design-system/library-matrix.json';
import { type CanvasElement } from '../canvas/model';
import { allowedParents, internalComponents, slotRules } from '../design-system/composition';
import { defaults, definition, type PropValue } from '../registry';
import { catalog, tokens } from '../design-system/catalog.generated';
import { DSRenderer } from '../renderer/DSRenderer';
import { prepareRender, sourceNode } from '../renderer/prepare';
import { WebPageLayers, type Layer, layers } from '../web-page/WebPageLayers';
import { Modal } from '../workspace/Overlays';
import { Glyph, PanelHeading, Status } from './Controls';
import { useWorkspaceTheme } from './Theme';
import { useBoardCatalogSample, type BoardCatalogSample } from './board-catalog-sample';

const sections = ['Основы', 'Компоненты', 'Иконки', 'AI Chat', 'Уведомления', 'Визуализация данных', 'Движение', 'Design QA'] as const;
type Section = typeof sections[number];
type Definition = typeof catalog[number];
type ButtonState = 'default' | 'hover' | 'pressed' | 'disabled';
type Support = 'strict' | 'slot' | 'embedded' | 'reference';
type Origin = 'wdeaf' | 'zarya' | 'proposed';
type Sample = 'shown' | 'absent';
type SourceVariant = { node: string; support: Support };
type BoardEntry = {
  id: string;
  label: string;
  sections: readonly Section[];
  origin: Origin;
  source: { file: string; setNode?: string; exampleNode?: string; keys: readonly string[] };
  names: readonly string[];
  variants: readonly SourceVariant[];
  variantProps: Definition['variantProps'];
  preview?: 'strict-button';
};

const colors = ['background', 'surface', 'raised', 'border', 'text', 'muted', 'action', 'success', 'error', 'focus', 'input', 'disabled'];
const states = [
  { id: 'default', label: 'По умолчанию', surface: 'surface/primary/default' },
  { id: 'hover', label: 'Наведение', surface: 'surface/primary/hover' },
  { id: 'pressed', label: 'Нажатие', surface: 'surface/primary/pressed' },
  { id: 'disabled', label: 'Недоступно', surface: 'surface/disabled/overlay-light' },
] as const satisfies ReadonlyArray<{ id: ButtonState; label: string; surface: keyof typeof tokens }>;
const supportLabels: Record<Support, string> = {
  strict: 'Strict',
  slot: 'Slot Only',
  embedded: 'Встроен в реализацию',
  reference: 'Reference Only',
};
const originLabels: Record<Origin, string> = {
  wdeaf: 'Оригинал WDeaf',
  zarya: 'Композиция ЗАРИ',
  proposed: 'Предложенное расширение',
};
const sampleLabels: Record<Sample, string> = {
  shown: 'Есть демонстрация',
  absent: 'Без демонстрации',
};
const figmaFile = 'wiJYO9bWctpEiq2STFkNYU';
const sourceDigest = '031acec61763a7354a335d6ab5db7017a7ae72f48247c20413e51b8eb68dca7e';

function getButtonSample(state: ButtonState) {
  return { ...fixture, elements: [{ id: 'board-button', component: 'button' as const,
    variantProps: { size: 'm' as const, variant: 'primary' as const, colorScheme: 'accent' as const, state },
    editorProps: { label: 'Button label' } }] };
}

// Source identities missing from the older seeds, verified against the pinned .fig.
const sourceSets: Partial<Record<string, string>> = { button: '15:17152', input: '115:70', select: '195:56849', checkbox: '44:354' };
const matrix: Record<string, readonly { nodeId: string; props: Record<string, PropValue> }[]> = variantMatrix;

function probeElement(component: string, variantProps: Record<string, PropValue> = {}): CanvasElement {
  const entry = definition(component);
  return { id: 'board-' + component, component, variantProps: { ...defaults(entry.variantProps), ...variantProps }, editorProps: defaults(entry.editorProps) };
}

function checkVariant(element: CanvasElement, node: string, root = element): boolean {
  const result = prepareRender({ ...fixture, elements: [root] });
  return result.valid && sourceNode(element as Parameters<typeof sourceNode>[0]) === node;
}

function getVariantSupport(element: CanvasElement, node: string): Support {
  if (checkVariant(element, node)) return 'strict';
  if (!internalComponents.has(element.component)) return 'reference';

  function wrapInSlot(child: CanvasElement): CanvasElement | undefined {
    for (const parent of allowedParents[child.component] ?? []) {
      const match = Object.entries(slotRules[parent] ?? {}).find(([, rule]) => rule.component === child.component);
      if (!match) continue;
      const [slot] = match;
      const props = parent === 'items-list' ? { amount: 'x1' } : undefined;
      const wrapped = { ...probeElement(parent, props), slots: { [slot]: [child] } };
      return internalComponents.has(parent) ? wrapInSlot(wrapped) : wrapped;
    }
  }

  const root = wrapInSlot(element);
  if (root && checkVariant(element, node, root)) return 'slot';

  // TagGroup emits this exact TagMore itself and exposes no TagMore document slot.
  return element.component === 'tag-more' && element.variantProps.size === 'm'
    && element.variantProps.variant === 'primary' && element.variantProps.state === 'default'
    && prepareRender({ ...fixture, elements: [probeElement('tag-group')] }).valid ? 'embedded' : 'reference';
}

function getVariants(entry: Definition, example?: string, cell?: string): SourceVariant[] {
  const variants = new Map<string, Support>();
  for (const element of fixture.elements) {
    if (element.component !== entry.id) continue;
    const result = prepareRender({ ...fixture, elements: [element] });
    const node = result.valid ? sourceNode(result.value.elements[0]) : null;
    if (node) variants.set(node, 'strict');
  }
  for (const row of matrix[entry.id] ?? []) {
    variants.set(row.nodeId, getVariantSupport(probeElement(entry.id, row.props), row.nodeId));
  }
  for (const node of [example, cell]) {
    if (node && !variants.has(node)) variants.set(node, 'reference');
  }
  return [...variants].map(([node, support]) => ({ node, support }));
}

// Catalog cards keep one identity per family. Origin, support and demo are separate.
const boardEntries: readonly BoardEntry[] = catalog.map(entry => {
  const source: { fileKey?: string; componentSetNodeId?: string; exampleComponentNodeId?: string; exampleFrameNodeId?: string; cellComponentNodeId?: string; componentKey?: string } = entry.figma;
  const setNode = source.componentSetNodeId ?? sourceSets[entry.id];
  const exampleNode = source.exampleComponentNodeId ?? source.exampleFrameNodeId;
  return {
    id: entry.id,
    label: entry.label,
    sections: entry.id === 'hint' ? ['Компоненты', 'Уведомления'] : ['Компоненты'],
    origin: 'wdeaf',
    source: { file: source.fileKey ?? figmaFile, setNode, exampleNode, keys: source.componentKey ? [source.componentKey] : [] },
    names: [entry.id, entry.label, entry.label.split(' / ').at(-1) ?? entry.label],
    variants: getVariants(entry, exampleNode, source.cellComponentNodeId),
    variantProps: entry.variantProps,
    preview: entry.id === 'button' ? 'strict-button' : undefined,
  };
});

function normalize(value: string) {
  return value.trim().toLowerCase().replace(/(\d)-(\d)/g, '$1:$2');
}

function getMatchedVariants(entry: BoardEntry, query: string, support: Support | 'all') {
  const isFamilyMatch = !query || [...entry.names, entry.source.setNode ?? '', ...entry.source.keys]
    .some(value => normalize(value).includes(query));
  return entry.variants.filter(variant =>
    (isFamilyMatch || normalize(variant.node).includes(query)) && (support === 'all' || variant.support === support));
}

function Foundations() {
  return <div className="zs-board-grid">
    <section>
      <PanelHeading icon="grid">Цвет</PanelHeading>
      <div className="zs-swatches">{colors.map(name =>
        <div key={name}><i style={{ background: 'var(--zs-' + name + ')' }} /><code>{name}</code></div>)}</div>
    </section>
    <section>
      <PanelHeading icon="type">Типографика</PanelHeading>
      <strong className="zs-type-sample">Аа Бб</strong>
      <p>Manrope</p><code>12 / 14 / 16 / 24 / 48 px</code>
    </section>
    <section>
      <PanelHeading icon="layers">Сетка и поверхности</PanelHeading>
      <p>Отступы</p><div className="zs-scale">{[4, 8, 12, 16, 24, 32].map(size => <span key={size}><i style={{ width: size }} />{size}</span>)}</div>
      <p>Радиус панели 8 px, карточки 12 px.</p>
    </section>
  </div>;
}

const boardFontName = 'WDeaf Board Manrope';
let boardFont: Promise<void> | undefined;

function loadBoardFont(host: Element, fonts: FontFaceSet) {
  // The protected pilot serves same-origin assets and has no separate 500 font route.
  // Read the bundled Latin bytes from the board stylesheet without a data: request.
  const source = getComputedStyle(host).getPropertyValue('--zs-board-font-source');
  const encoded = /;base64,([A-Za-z0-9+/=]+)/.exec(source)?.[1];
  if (!encoded) return;
  boardFont ??= new FontFace(boardFontName, Uint8Array.from(atob(encoded), byte => byte.charCodeAt(0)), { weight: '500' })
    .load().then(face => { fonts.add(face); }).catch(() => { boardFont = undefined; });
}

function StrictButtonPreview({ state }: { state: ButtonState }) {
  // Keep the sample out of the host's legacy button rules.
  const [container, setContainer] = useState<ShadowRoot | null>(null);
  const connect = useCallback((element: HTMLDivElement | null) => {
    if (element) setContainer(element.shadowRoot ?? element.attachShadow({ mode: 'open' }));
  }, []);
  useLayoutEffect(() => {
    const button = container?.querySelector<HTMLButtonElement>('.wdr-button');
    if (!button || !container) return;
    loadBoardFont(container.host, button.ownerDocument.fonts);
    button.style.fontFamily = `"${boardFontName}", Manrope, sans-serif`;
    // Preserve fractional glyph advances for the comparison with the Figma sample.
    button.style.textRendering = 'geometricPrecision';
  }, [container, state]);

  return <div className="zs-board-strict" style={{ color: tokens['text/default/body'].value }} ref={connect}>
    {container && createPortal(<DSRenderer screen={getButtonSample(state)} />, container)}
  </div>;
}

function ButtonComparison({ requestedState, catalogSample }: { requestedState: ButtonState; catalogSample: BoardCatalogSample }) {
  const fileInput = useRef<HTMLInputElement>(null);
  const chooseButton = useRef<HTMLButtonElement>(null);
  const { geometry } = catalogSample;
  const [selectedState, setSelectedState] = useState<ButtonState | null>(null);
  const state = selectedState ?? requestedState;
  const style = states.find(item => item.id === state)!;
  const source = sourceNode(getButtonSample(state).elements[0])!;
  const disabled = state === 'disabled';
  const ink = disabled ? 'text/disabled/overlay-strong' : 'text/on-color/body';

  return <div className="zs-board-details" data-source-node={source} data-source-digest={sourceDigest}>
    <dl className="zs-board-facts">
      <div><dt>Вариант</dt><dd><FigmaNode node={source} file={figmaFile} /></dd></div>
      <div><dt>Свойства</dt><dd><code>m / primary / accent</code></dd></div>
      <div><dt>Геометрия оригинала</dt><dd>101 × 35 px · радиус 4 px</dd></div>
    </dl>
    <label className="zs-board-field">Состояние Button
      <select value={state} onChange={event => {
        const next = states.find(item => item.id === event.target.value);
        if (next) setSelectedState(next.id);
      }}>{states.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</select>
    </label>
    <div className="zs-board-compare">
      <figure>
        <figcaption>Оригинал WDeaf <small>Геометрия локального .fig · Light</small></figcaption>
        <div className="zs-board-stage">
          {geometry ? <svg width="101" height="35" viewBox="0 0 101 35" role="img" aria-label="Оригинальный образец Button label">
            <path d={geometry.frame} fill={disabled ? '#445371' : tokens[style.surface].value} fillOpacity={disabled ? 0.05 : 1} />
            <g fill={disabled ? '#445371' : tokens[ink].value} fillOpacity={disabled ? 0.5 : 1}>
              {geometry.label.map((outline, index) => <path key={index} d={outline} />)}
            </g>
          </svg> : <span className="zs-board-original-message">Оригинальный образец недоступен</span>}
        </div>
      </figure>
      <figure>
        <figcaption>Реализация ЗАРИ <small>Strict Renderer v3 · Light</small></figcaption>
        <div className="zs-board-stage"><StrictButtonPreview state={state} /></div>
      </figure>
    </div>
    <div className="zs-board-source-actions">
      <input type="file" accept=".json" ref={fileInput} hidden aria-label="Экспорт Button из WDeaf Source Catalog"
        onChange={event => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (file) void catalogSample.selectFile(file);
        }} />
      <button type="button" className="z-button" ref={chooseButton} onClick={() => fileInput.current?.click()}>Выбрать локальный образец</button>
      {geometry && <button type="button" className="z-button" onClick={() => {
        chooseButton.current?.focus();
        catalogSample.disconnect();
      }}>Отключить образец</button>}
      <small>Экспорт Button из приватного WDeaf Source Catalog хранится в памяти открытой доски.</small>
      <span role="status">{catalogSample.message}</span>
    </div>
    <p>Оригинал имеет фиксированную ширину. Реализация рассчитывает ширину по тексту и метрикам браузера.</p>
    <dl className="zs-board-facts">
      <div><dt>Поверхность</dt><dd><code>{style.surface}</code><br />{tokens[style.surface].value}</dd></div>
      <div><dt>Текст</dt><dd><code>{ink}</code><br />{tokens[ink].value}</dd></div>
      <div><dt>Типографика оригинала</dt><dd>Manrope Medium 12/14 px</dd></div>
    </dl>
    <details className="zs-board-creed">
      <summary>Component Creed</summary>
      <p>Button запускает действие или служит навигационной ссылкой. Источник WDeaf: <FigmaNode node="15:17152" file={figmaFile} />.</p>
      <p>В ЗАРЕ используйте кнопку для явной команды, ссылку для перехода. Дайте действию доступное имя и видимый фокус. Показывайте Disabled только при недоступном действии. Поведение подтверждено здесь только для выбранного Strict-образца.</p>
    </details>
  </div>;
}

function FigmaNode({ node, file }: { node: string; file: string }) {
  return <a href={`https://www.figma.com/design/${file}/?node-id=${node.replace(':', '-')}`} target="_blank" rel="noreferrer"><code>{node}</code></a>;
}

function DefinitionPassport({ entry, query, variants, catalogSample }: { catalogSample: BoardCatalogSample; entry: BoardEntry; query: string; variants: readonly SourceVariant[] }) {
  const { exampleNode, file, setNode } = entry.source;
  const requestedState = states.find(item => sourceNode(getButtonSample(item.id).elements[0]) === query)?.id ?? 'default';

  return <article className="zs-board-passport" data-component-id={entry.id} data-figma-file-key={file}>
    <header><h2>{entry.label}</h2></header>
    <dl className="zs-board-facts">
      <div><dt>Происхождение</dt><dd>{originLabels[entry.origin]}</dd></div>
      <div><dt>Поддержка вариантов</dt><dd>{[...new Set(variants.map(variant => supportLabels[variant.support]))].join(' · ')}</dd></div>
      <div><dt>Демонстрация на доске</dt><dd>{sampleLabels[entry.preview ? 'shown' : 'absent']}</dd></div>
      {setNode && <div><dt>Набор</dt><dd><FigmaNode node={setNode} file={file} /></dd></div>}
      {!entry.preview && variants.length === 1 && <div><dt>Вариант</dt><dd><FigmaNode node={variants[0].node} file={file} /></dd></div>}
    </dl>
    {entry.preview === 'strict-button' ? <ButtonComparison key={requestedState} requestedState={requestedState} catalogSample={catalogSample} /> : <>
      {exampleNode && variants.length > 1 && <p>Пример WDeaf <FigmaNode node={exampleNode} file={file} />.</p>}
      {entry.id === 'table' && <p>Таблица не поддерживается Strict Renderer.</p>}
      {variants.some(variant => variant.support === 'slot') && <p>Только в разрешённом слоте родителя. Как корневой компонент недоступен.</p>}
      <details className="zs-board-creed">
        <summary>Проверенные узлы</summary>
        <dl className="zs-board-facts">{variants.map(variant => <div key={variant.node}>
          <dt><FigmaNode node={variant.node} file={file} /></dt><dd>{supportLabels[variant.support]}</dd>
        </div>)}</dl>
      </details>
      <details className="zs-board-creed">
        <summary>Свойства Registry</summary>
        <dl className="zs-board-facts">{Object.entries(entry.variantProps).map(([name, value]) => <div key={name}>
          <dt><code>{name}</code></dt><dd>{'values' in value ? value.values.join(', ') : value.type}</dd>
        </div>)}</dl>
      </details>
    </>}
  </article>;
}

function ShellSamples() {
  const [dialog, setDialog] = useState(false);
  const [layer, setLayer] = useState<Layer | null>('hero');
  const [sample, setSample] = useState('Готово');
  return <details className="zs-board-creed zs-board-shell-samples">
    <summary>Образцы оболочки</summary>
    <p>Композиция ЗАРИ</p>
    <div className="zs-board-grid">
      <section>
        <PanelHeading icon="controls">Элементы управления</PanelHeading>
        <label>Название<input defaultValue="Страница события" /></label>
        <label>Устройство<select><option>Desktop</option><option>Tablet</option><option>Mobile</option></select></label>
        <div className="zs-row"><button type="button" className="z-button z-primary" onClick={() => setDialog(true)}>Открыть диалог</button>
          <button type="button" className="z-button" disabled>Недоступно</button></div>
      </section>
      <section>
        <PanelHeading icon="layers">Слои и панели</PanelHeading>
        <WebPageLayers selected={layer} onSelect={setLayer} /><Status>Выбран слой · {layers.find(row => row.id === layer)?.title}</Status>
      </section>
      <section>
        <PanelHeading icon="window">Состояние панели</PanelHeading>
        <label>Образец<select value={sample} onChange={event => setSample(event.target.value)}>{['Готово', 'Черновик', 'Ошибка', 'Загрузка', 'Пусто'].map(value => <option key={value}>{value}</option>)}</select></label>
        <Status tone={sample === 'Ошибка' ? 'error' : sample === 'Черновик' ? 'draft' : sample === 'Готово' ? 'ok' : 'neutral'}>{sample}</Status>
        {sample === 'Загрузка' && <progress aria-label="Образец загрузки" />}
        {sample === 'Пусто' && <p>В этом списке пока нет элементов.</p>}
        {sample === 'Ошибка' && <p>Введите текст заголовка.</p>}
      </section>
    </div>
    <Modal title="Пример диалога" open={dialog} onClose={() => setDialog(false)}><div className="z-modal-body"><p>Образец модального окна платформы.</p><button className="z-button z-primary" onClick={() => setDialog(false)}><Glyph name="back" />К доске</button></div></Modal>
  </details>;
}

export function ComponentBoard() {
  const catalogSample = useBoardCatalogSample();
  const theme = useWorkspaceTheme();
  const resultsId = useId();
  const searchField = useRef<HTMLInputElement>(null);
  const [section, setSection] = useState<Section>('Основы');
  const [selection, setSelection] = useState<string>('button');
  const [search, setSearch] = useState('');
  const [support, setSupport] = useState<Support | 'all'>('all');
  const [origin, setOrigin] = useState<Origin | 'all'>('all');
  const [sample, setSample] = useState<Sample | 'all'>('all');
  const query = normalize(search);
  const filtered = Boolean(query) || support !== 'all' || origin !== 'all' || sample !== 'all';
  const showFoundations = section === 'Основы' && !filtered;
  const results = boardEntries
    .filter(entry => (section === 'Основы' || entry.sections.includes(section))
      && (origin === 'all' || entry.origin === origin)
      && (sample === 'all' || Boolean(entry.preview) === (sample === 'shown')))
    .map(entry => ({ entry, variants: getMatchedVariants(entry, query, support) }))
    .filter(result => result.variants.length > 0);
  const active = results.find(result => result.entry.id === selection) ?? results[0];

  return <section className="zs-board zs-component-board" aria-label="Компонентная доска ZARYA DS"
    data-board-theme={theme.mode} data-board-scheme={theme.scheme}>
    <header className="zs-board-heading">
      <h1>ZARYA DS</h1>
      <p>Библиотека компонентов и их поддержка в ЗАРЕ.</p>
    </header>
    <div className="zs-board-tools">
      <label className="zs-board-field">Поиск компонентов
        <input ref={searchField} type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder="Название, Node ID или Component Key" aria-controls={resultsId} />
      </label>
      <label className="zs-board-field">Категория
        <select value={section} onChange={event => {
          const next = sections.find(item => item === event.target.value);
          if (next) setSection(next);
        }}>{sections.map(item => <option key={item}>{item}</option>)}</select>
      </label>
      <label className="zs-board-field">Происхождение
        <select value={origin} onChange={event => setOrigin(event.target.value as Origin | 'all')}>
          <option value="all">Все источники</option>
          {Object.entries(originLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      <label className="zs-board-field">Поддержка
        <select value={support} onChange={event => setSupport(event.target.value as Support | 'all')}>
          <option value="all">Все статусы</option>
          {Object.entries(supportLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      <label className="zs-board-field">Демонстрация
        <select value={sample} onChange={event => setSample(event.target.value as Sample | 'all')}>
          <option value="all">Все карточки</option>
          {Object.entries(sampleLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
    </div>
    <div id={resultsId} className="zs-board-results">
      {showFoundations ? <Foundations /> : <>
        <p className="zs-board-result-count" role="status">{`Семейств: ${results.length}`}</p>
        {active ? <div className="zs-board-layout">
          <nav aria-label="Семейства компонентов" className="zs-board-families">
            {results.map(({ entry, variants }) => <button key={entry.id} type="button" className="z-button" aria-pressed={entry.id === active.entry.id}
              onClick={() => setSelection(entry.id)}><span>{entry.label}</span><small>{[...new Set(variants.map(variant => supportLabels[variant.support]))].join(' · ')}</small></button>)}
          </nav>
          <DefinitionPassport key={active.entry.id} entry={active.entry} variants={active.variants} query={query} catalogSample={catalogSample} />
        </div> : <div className="zs-board-empty">
          <p>{filtered ? 'Совпадений нет.' : 'В этом разделе пока нет подключённых образцов.'}</p>
          {(search || filtered) && <button type="button" className="z-button" onClick={() => {
            setSearch('');
            setSupport('all');
            setOrigin('all');
            setSample('all');
            searchField.current?.focus();
          }}>Сбросить фильтры</button>}
        </div>}
      </>}
    </div>
    <ShellSamples />
  </section>;
}
