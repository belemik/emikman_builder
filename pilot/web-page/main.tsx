import '../../src/studio/component-board.css';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { WebPageEditor, useEventSession, type SharedPageChrome } from '../../src/web-page/WebPageEditor';
import { AIHeading } from './AIHeading';
import { Library, type LibraryReceipt, type StudioActivity, type StudioTarget } from './Library';
import { HEADING_APPLY } from '../../src/projects/heading-proposal.dto';
import { ProjectLibrary, type LibraryPreferences, type ProjectLibrarySource } from './ProjectLibrary';
import { defaultShell, ShellInspector, SiteShellPart } from './SiteShell';
import { parseSiteShell, SHELL_WRITE, type SiteShell } from '../../src/projects/site-shell.dto';
import { SiteStudio, type PreviewSelection, type SiteEdits, type SiteView } from './SiteStudio';
import { SITE_PAGE_LIMIT, SITE_PROJECT_PROFILE, SITE_WRITE, type PersistedSite } from '../../src/projects/site-manifest.dto';
import { Modal } from '../../src/workspace/Overlays';
import { BrandMark, Glyph } from '../../src/studio/Controls';
import { ThemeProvider, ThemeSelect, useWorkspaceTheme } from '../../src/studio/Theme';
import { ADD_WEB_PAGE_DOCUMENT, CREATE_WEB_PAGE_PROJECT, SAVE_COMPONENT_PAGE, isWebPageSave,
  type WebPageDocumentSummary } from '../../src/projects/web-page-repository.dto';
import { validateEditablePage, type EditableWebPage, type TextSection } from '../../src/web-page/component-page';
import type { Layer } from '../../src/web-page/WebPageLayers';
import { rebaseConfirmedHeading, syncConfirmedHeading, type ConfirmedHeading, type PageDraft } from '../../src/web-page/useEventSession';
import type { WebPageV01 } from '../../src/web-page/contract';
import event from '../../tests/fixtures/web-page/event.valid.json';
import '@fontsource/manrope/400.css';
import '@fontsource/manrope/600.css';
import '@fontsource/manrope/700.css';
import '../../src/workspace/workspace.css';
import '../../src/studio/studio.css';
import '../../src/web-page/web-page.css';
import './pilot.css';
import './library.css';
import {
  addPage, confirmHeadingSave, confirmSave, confirmShellSave, confirmSiteSave, createProject, dispatch, listDocuments, loginWithPassword, logoutSession, readSite, saveSite,
  openPage, parseLocator, readPage, recoverOperation, sameContext, savePage, saveShell,
  type BrowserSession, type Command, type Confirmed, type HeadingCommand, type Locator, type OperationProof,
} from './client';

type DocumentList = ProjectLibrarySource | { kind: 'cancelled' };

function confirmedDocumentList(list: { documents: readonly WebPageDocumentSummary[]; truncated: boolean }, projectId?: string): DocumentList {
  return { kind: 'ready', truncated: list.truncated,
    documents: projectId ? list.documents.filter(doc => doc.revision.projectId === projectId) : list.documents };
}
type LibraryDestination = { kind: 'open'; doc: WebPageDocumentSummary } | { kind: 'create'; payload: string };
const unifiedEnabled = document.documentElement.dataset.unifiedWorkspace === 'enabled';
const libraryEnabled = !unifiedEnabled && document.documentElement.dataset.projectLibrary === 'enabled';
type ManagedStudio = {
  target:StudioTarget;
  visible:boolean;
  projectName:string;
  session:BrowserSession;
  list:DocumentList;
  updateSession:(session:BrowserSession)=>void;
  receiptDrafts:readonly ReceiptDraft[];
  saveReceiptDraft:(draft:ReceiptDraft)=>void;
  back:()=>void;
  close:()=>void;
  report:(id:string,activity:StudioActivity)=>void;
  acknowledge:(receipt:LibraryReceipt)=>void;
  invalidateWorkspaceList:()=>void;
};
type OpenDocument = {
  confirmed: Confirmed;
  initial: EditableWebPage;
  accepted: EditableWebPage;
  draft: PageDraft | null;
  savedPayload: string;
  savedTitle: string;
  confirmedHeading?: ConfirmedHeading;
};
const eventPage = event as WebPageV01;
const isEdited = (doc: OpenDocument) => doc.draft !== null || JSON.stringify(doc.accepted) !== doc.savedPayload;

type DocumentStatus = 'opened' | 'idle' | 'saved' | 'invalid' | 'conflict' | 'write-rejected' | 'site-capacity' | 'ai-capacity' | 'ai-auth-refused' | 'ai-expired' | 'ai-stopped' | 'denied';
type ReceiptRecovery = { kind: 'writing' | 'unknown' | 'expired'; command: Command };
type DisplayStatus = DocumentStatus | 'dirty' | 'busy' | 'unknown' | 'auth-required' | 'receipt-expired';
const labels: Record<DisplayStatus, string> = {
  opened: 'Открыта подтверждённая ревизия', idle: 'Синтетический режим', dirty: 'Изменено', busy: 'Выполняется запрос…',
  saved: 'Сохранено', invalid: 'Ошибка валидации', conflict: 'Конфликт ревизий',
  'write-rejected': 'Сохранение отклонено. Правки остались в редакторе.',
  'site-capacity': 'Очередь занята. Правки остались в этой вкладке. Нажмите «Сохранить структуру» ещё раз.',
  'ai-capacity': 'Очередь занята. Предложение не записано. Можно повторить сохранение вручную.',
  'ai-auth-refused': 'Предложение не записано. После повторного входа можно подтвердить сохранение вручную.',
  'ai-expired': 'Срок подтверждения истёк. Запросите новое предложение.',
  'ai-stopped': 'Предложение не сохранено. Проверьте текущую ревизию и ручные правки заголовка, затем запросите новое предложение.',
  unknown: 'Исход сохранения неизвестен. Проверьте исходный receipt.',
  denied: 'Не удалось открыть указанную ревизию.',
  'auth-required': 'Сессия недействительна. Введите пароль, затем повторите действие.',
  'receipt-expired': 'Срок проверки receipt истёк. Исход операции не подтверждён. Сверьте исходную операцию.',
};

type AccessFeedback = { message: string; invalidPassword?: true };
const accessErrors: Readonly<Partial<Record<string, AccessFeedback>>> = {
  C_PASSWORD_DENIED: { message: 'Пароль не подошёл. Введите его ещё раз.', invalidPassword: true },
  C_PASSWORD_LIMIT: { message: 'Слишком много попыток. Повторите через минуту.' },
  C_PASSWORD_SETUP: { message: 'Локальный пароль ещё не настроен.' },
  C_PASSWORD_DISABLED: { message: 'Вход по паролю на этом стенде недоступен.' },
  C_AUTH_NETWORK: { message: 'Не удалось связаться с сервером. Проверьте соединение и повторите попытку.' },
  C_AUTH_UNAVAILABLE: { message: 'Не удалось проверить вход. Повторите попытку.' },
  C_REAUTH_PIN: { message: 'Сессию для этой ревизии подтвердить не удалось.' },
  C_REAUTH_WORKSPACE: { message: 'Сессию для этого Workspace подтвердить не удалось.' },
};

function accessFeedback(code: string): AccessFeedback | undefined {
  return Object.hasOwn(accessErrors, code) ? accessErrors[code] : undefined;
}

function accessErrorCode(error: unknown): string {
  const code = error instanceof Error ? error.message : '';
  return accessFeedback(code) ? code : 'C_AUTH_UNAVAILABLE';
}

function DevPasswordForm({ action, disabled, busy, error: errorCode, onSubmit, onChange }: {
  action: string; disabled: boolean; busy: boolean; error: string;
  onSubmit: (password: string) => Promise<void>; onChange: () => void;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const restoreFocus = useRef(false);
  const [revealed, setRevealed] = useState(false);
  const [invalidFormat, setInvalidFormat] = useState(false);
  const error = accessFeedback(errorCode);
  const feedback = invalidFormat
    ? 'Вставьте пароль целиком или проверьте, что ввели его полностью. Допустимый размер — 12–256 байт UTF-8.'
    : error?.message;
  const disabledControls = disabled || busy;

  useLayoutEffect(() => {
    if (busy) return;
    const shouldRestore = restoreFocus.current;
    restoreFocus.current = false;
    if (shouldRestore && error && !disabled && document.activeElement === document.body) {
      input.current?.focus();
    }
  }, [busy, disabled, error]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabledControls || !input.current) return;
    const password = input.current.value;
    // A UTF-8 encoding cannot use fewer bytes than the input has UTF-16 units.
    // Validate the whole value without truncating a paste or encoding unbounded input.
    const bytes = password.length <= 256 ? new TextEncoder().encode(password) : null;
    const valid = bytes !== null && bytes.length >= 12 && bytes.length <= 256;
    bytes?.fill(0);
    if (!valid) {
      setInvalidFormat(true);
      input.current.focus();
      return;
    }
    const active = document.activeElement;
    restoreFocus.current = active === document.body || event.currentTarget.contains(active);
    setInvalidFormat(false);
    input.current.value = '';
    setRevealed(false);
    void onSubmit(password);
  }

  return <form className="live-access" onSubmit={submit} noValidate>
    <label htmlFor={id}>Пароль</label>
    <div className="live-password-row">
      <input ref={input} id={id} type={revealed ? 'text' : 'password'} autoComplete="off"
        autoCapitalize="none" spellCheck={false} required disabled={disabledControls}
        aria-invalid={invalidFormat || error?.invalidPassword} aria-describedby={feedback ? id + '-feedback' : undefined}
        onChange={() => { setInvalidFormat(false); onChange(); }} />
      <button className="z-button" type="button" aria-controls={id} disabled={disabledControls}
        onClick={() => setRevealed(value => !value)}>{revealed ? 'Скрыть пароль' : 'Показать пароль'}</button>
    </div>
    <p id={id + '-feedback'} role="alert">{feedback}</p>
    {busy && <p role="status">Проверяем пароль…</p>}
    <button className="z-button z-primary" type="submit" disabled={disabledControls}>{action}</button>
  </form>;
}

type ProjectEdit = { title: string; documentId: string; hero: { heading: string; body: string }; sections?: readonly TextSection[] };
type ReceiptDraft = {
  projectId: string;
  edits: readonly (ProjectEdit & { revisionId: string; applied: EditableWebPage; draft: PageDraft | null })[];
  structure: SiteEdits | null;
  shell: SiteShell | null;
};
const draftLifetime = 'Черновики хранятся только в текущей вкладке.';

function CopyProjectEdits({ edits, structure, shell }: {
  edits: readonly ProjectEdit[]; structure?: SiteEdits | null; shell?: SiteShell | null;
}) {
  const id = useId();
  const value = JSON.stringify(structure || shell ? { documents: edits, ...(structure ? { structure } : {}), ...(shell ? { shell } : {}) } : edits, null, 2);
  const field = useRef<HTMLTextAreaElement>(null);
  const current = useRef(value);
  const [copying, setCopying] = useState(false);
  const [copyResult, setCopyResult] = useState<{ value: string; copied: boolean }>();
  useLayoutEffect(() => { current.current = value; }, [value]);
  const feedback = copyResult?.value === value ? copyResult.copied
    ? shell ? 'Правки общей оболочки и другие черновики скопированы.' : structure ? 'Правки страниц и структуры скопированы.' : 'Скопировано в буфер обмена. Количество страниц — ' + edits.length + '.'
    : 'Не удалось скопировать. Выделите текст и скопируйте его вручную.' : '';

  async function copy() {
    if (copying) return;
    setCopyResult(undefined);
    setCopying(true);
    try {
      await navigator.clipboard.writeText(value);
      if (current.current === value) setCopyResult({ value, copied: true });
    } catch {
      if (current.current !== value) return;
      setCopyResult({ value, copied: false });
      field.current?.focus();
      field.current?.select();
    } finally {
      setCopying(false);
    }
  }

  return <div className="live-copy-edits">
    <button type="button" className="z-button" disabled={copying} onClick={() => void copy()}>Скопировать все правки</button>
    <label htmlFor={id}>Правки для ручного копирования</label>
    <textarea id={id} ref={field} value={value} readOnly />
    {feedback && <p role="status">{feedback}</p>}
  </div>;
}

function ExpiredReceiptDrafts({ drafts }: { drafts: readonly ReceiptDraft[] }) {
  if (drafts.length === 0) return null;
  return <section className="live-conflict" aria-label="Правки после истечения receipt">
    <p>Копии правок остаются в этой вкладке. Откройте актуальную ревизию и перенесите нужные правки вручную.</p>
    {drafts.map(({ projectId, edits, structure, shell }, index) => <details key={projectId + ':' + index}>
      <summary>{edits[0]?.title ?? 'Черновики сайта'} · {projectId}</summary>
      <CopyProjectEdits edits={edits} structure={structure} shell={shell} />
    </details>)}
  </section>;
}

function ConflictRecovery({ edits, structure, shell, onBack }: {
  edits: readonly ProjectEdit[]; structure: SiteEdits | null; shell: SiteShell | null; onBack: () => void;
}) {
  return <section className="live-conflict" aria-label="Восстановление после конфликта">
    <p>Проект был изменён в другой вкладке. Ваши правки сохранены в текущей вкладке.</p>
    <details>
      <summary>Как продолжить работу</summary>
      <ol>
        <li>Скопируйте все правки проекта.</li>
        <li>Откройте актуальный проект из «Моих документов».</li>
        <li>Найдите нужные страницы по названию и Document ID. Вставьте значения в Inspector. Если в копии есть секции, восстановите их содержимое и порядок по списку.</li>
        <li>Примените и сохраните каждую страницу. Дождитесь подтверждения ревизии.</li>
      </ol>
      {(structure || shell) && <p>Копия также включает черновики структуры и общей оболочки, если они есть.</p>}
      {(edits.length > 0 || structure || shell) && <CopyProjectEdits edits={edits} structure={structure} shell={shell} />}
      <button type="button" className="z-button" onClick={onBack}>Перейти в «Мои документы»</button>
    </details>
  </section>;
}

function StudioEditor({ active, document, projectLabel, onBack, controls, shared, initialPreview, promoting, onPreviewChange, onDraftChange, onApply }: {
  active: boolean; document: OpenDocument; projectLabel: string; onBack: () => void; controls: ReactNode; shared?: SharedPageChrome; initialPreview: boolean; promoting: boolean;
  onPreviewChange: () => void;
  onDraftChange: (draft: PageDraft | null) => void; onApply: (page: EditableWebPage, draft: PageDraft | null) => void;
}) {
  const [selection, setSelection] = useState<Layer | null>(null);
  const savedVersion = promoting ? '0.2' : document.confirmed.context.contract;
  const session = useEventSession(document.initial, { onDraftChange, onApply, savedVersion, locked: false, confirmedHeading: document.confirmedHeading });
  return active ? <WebPageEditor session={session} projectLabel={projectLabel} pageTitle={document.savedTitle} onBack={onBack} storageControls={controls} shared={shared} initialPreview={initialPreview}
    initialSelection={selection} onSelectionChange={setSelection} onPreviewChange={onPreviewChange} /> : null;
}

function Pilot({ onSignedOut, managed }: { onSignedOut: () => void; managed?:ManagedStudio }) {
  const [ownSession, setOwnSession] = useState<BrowserSession | null>(null);
  const session = managed?.session ?? ownSession;
  const token = session?.handle ?? '';
  const [loggingIn, setLoggingIn] = useState(false);
  const [loginError, setLoginError] = useState('');
  const [signingOut, setSigningOut] = useState(false);
  const [logoutError, setLogoutError] = useState(false);
  const [status, setStatus] = useState<DocumentStatus>('idle');
  const managedProjectId = managed?.target.locator.revision.projectId;
  const managedVisible = managed?.visible;
  const [documentList, setDocumentList] = useState<DocumentList>(() =>
    managed?.list.kind === 'ready' ? confirmedDocumentList(managed.list, managedProjectId) : { kind: 'idle' });
  const [listRetryRequested, setListRetryRequested] = useState(false);
  const studioSave = useRef<HTMLDivElement>(null);
  const [libraryReceipt, setLibraryReceipt]=useState<LibraryReceipt>();
  // The Create form belongs to the Workspace owner in this tab. The root
  // survives same-owner reauthentication and is remounted after sign-out.
  const [createTitle, setCreateTitle] = useState('');
  const [createAwaitingReauth, setCreateAwaitingReauth] = useState(false);
  const createReauthSummary = useRef<HTMLElement>(null);
  const referenceId=useId();
  const [workspaceOpen, setWorkspaceOpen] = useState(true);
  const [workspaceRead, setWorkspaceRead] = useState<WebPageDocumentSummary>();
  const [libraryPreferences, setLibraryPreferences] = useState<LibraryPreferences>({ query:'', view:'grid' });
  const [destination, setDestination] = useState<LibraryDestination | null>(null);
  const [locatorText, setLocatorText] = useState('');
  const [opened, setOpened] = useState<ReadonlyMap<string, OpenDocument>>(() => new Map());
  const [activeId, setActiveId] = useState<string>();
  const [projectRevision, setProjectRevision] = useState<Confirmed['revision']>();
  const [projectName, setProjectName] = useState<string>();
  const [siteView, setSiteView] = useState<SiteView>('editor');
  const [siteDraft, setSiteDraft] = useState<SiteEdits | null>(null);
  const [siteRead, setSiteRead] = useState<{ revisionId: string; kind: 'ready' | 'error'; snapshot: PersistedSite | null; shell: SiteShell | null }>();
  const [shellDraft, setShellDraft] = useState<SiteShell | null>(null);
  const [shellConfirmed, setShellConfirmed] = useState(false);
  const [submittedShellDraft, setSubmittedShellDraft] = useState<SiteShell | null>(null);
  const [editorPreviewTarget, setEditorPreviewTarget] = useState<string>();
  const [submittedSiteDraft, setSubmittedSiteDraft] = useState<SiteEdits | null>(null);
  const active = activeId ? opened.get(activeId) : undefined;
  const confirmed = active?.confirmed;
  const appliedPayload = active ? JSON.stringify(active.accepted) : undefined;
  const changed = active ? appliedPayload !== active.savedPayload : false;
  const localHeadingConflict = Boolean(active && (active.accepted.hero.heading !== active.savedTitle
    || active.draft?.hero && active.draft.hero.heading !== active.savedTitle));
  const edits: ProjectEdit[] = [];
  for (const [documentId, doc] of opened) {
    if (doc.confirmed.revision.projectId === projectRevision?.projectId && isEdited(doc)) {
      const sections = doc.accepted.version === '0.2' ? doc.accepted.sections.map(section => {
        const draft = doc.draft?.sections.find(item => item.id === section.id);
        return draft ? { ...section, heading: draft.heading, body: draft.body } : section;
      }) : undefined;
      edits.push({ title: doc.savedTitle, documentId,
        hero: doc.draft?.hero ?? { heading: doc.accepted.hero.heading, body: doc.accepted.hero.body.text },
        ...(sections ? { sections } : {}) });
    }
  }
  const hasDrafts = edits.length > 0;
  const projects = new Map<string, WebPageDocumentSummary[]>();
  if (documentList.kind === 'ready') {
    for (const doc of documentList.documents) {
      const id = doc.revision.projectId;
      const pages = projects.get(id);
      if (pages) pages.push(doc);
      else projects.set(id, [doc]);
    }
  }
  const projectPages = new Map<string, WebPageDocumentSummary>(
    (projectRevision ? projects.get(projectRevision.projectId) ?? [] : []).map(doc => [doc.documentId, doc]),
  );
  for (const [id, doc] of opened) projectPages.set(id, { ...doc.confirmed, title: doc.savedTitle });

  const [leaving, setLeaving] = useState<'workspace' | 'logout' | null>(null);
  const pageGuide = useId();
  const pageStrip = useRef<HTMLUListElement>(null);
  useLayoutEffect(() => {
    const strip = pageStrip.current;
    const current = strip?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!strip || !current) return;
    function revealCurrent() {
      if (!strip || !current) return;
      const track = strip.getBoundingClientRect();
      const item = current.getBoundingClientRect();
      if (item.left < track.left) strip.scrollLeft += item.left - track.left - 4;
      else if (item.right > track.right) strip.scrollLeft += item.right - track.right + 4;
    }
    revealCurrent();
    const observer = new ResizeObserver(revealCurrent);
    observer.observe(strip);
    observer.observe(current);
    return () => observer.disconnect();
  }, [activeId, managed?.visible]);
  // Receipt recovery belongs to the operation, not to the session or active document.
  const [receiptRecovery, setReceiptRecovery] = useState<ReceiptRecovery | null>(null);
  const receiptExpired = receiptRecovery?.kind === 'expired';
  const writingReceipt = receiptRecovery?.kind === 'writing';
  const pending = receiptRecovery && receiptRecovery.kind !== 'expired' ? receiptRecovery.command : null;
  const [operationProof, setOperationProof] = useState<OperationProof | null>(null);
  const [checkingRecovery, setCheckingRecovery] = useState(false);
  const [recoveryError, setRecoveryError] = useState(false);
  const proofStatus = useRef<HTMLParagraphElement>(null);
  const focusProofStatus = useRef(false);
  useLayoutEffect(() => {
    if (operationProof && focusProofStatus.current) {
      proofStatus.current?.focus();
      focusProofStatus.current = false;
    }
  }, [operationProof]);
  const [retryHeading, setRetryHeading] = useState<HeadingCommand | null>(null);
  const [lastWrite, setLastWrite] = useState<Command['op']>();
  const [recovered, setRecovered] = useState(false);
  const [reauth, setReauth] = useState<'idle' | 'checking' | 'accepted' | 'denied'>('idle');
  const [reauthError, setReauthError] = useState('');
  const [expiredToken, setExpiredToken] = useState<string>();
  const needsReauth = expiredToken === token;
  useEffect(() => {
    if (needsReauth && createAwaitingReauth) createReauthSummary.current?.focus();
  }, [needsReauth, createAwaitingReauth]);
  const [localReceiptDrafts, setReceiptDrafts] = useState<readonly ReceiptDraft[]>([]);
  const receiptDrafts = managed?.receiptDrafts ?? localReceiptDrafts;
  const writing = useRef(false);
  const listRequest = useRef(0);
  const workspaceRefresh = useRef<{ session: BrowserSession; request: number }>(null);
  const invalidateWorkspaceList = managed?.invalidateWorkspaceList ?? (() => {
    if (!unifiedEnabled) return;
    ++listRequest.current;
    setDocumentList(previous => previous.kind === 'loading' ? { kind: 'error' } : previous);
  });
  function setSession(next: BrowserSession) {
    if (managed) managed.updateSession(next);
    else {
      if (unifiedEnabled) invalidateWorkspaceList();
      else ++listRequest.current;
      setOwnSession(next);
    }
  }
  // A managed Studio can stay mounted while parked. Invalidate reads from the
  // previous visibility/lease before a late fulfillment can update its snapshot.
  useLayoutEffect(() => {
    if (managedVisible === undefined) return;
    setDocumentList(previous => previous.kind === 'loading' ? { kind: 'cancelled' } : previous);
    return () => { ++listRequest.current; };
  }, [managedVisible, token]);
  const pageRead = useRef<symbol | null>(null);
  const [readingPage, setReadingPage] = useState(false);
  const cancelPageRead = useCallback(() => {
    if (pageRead.current === null) return;
    pageRead.current = null;
    setReadingPage(false);
  }, []);

  // Invalidate the read when its session, project pin or view is replaced.
  useLayoutEffect(() => {
    setReadingPage(false);
    return () => { pageRead.current = null; };
  }, [token, projectRevision, siteView, needsReauth, managed?.visible, workspaceOpen]);

  // Only reopen() uses this signal. Each visible Studio owns its foreground reads.
  const foregroundReadSignal = useRef<AbortSignal | undefined>(undefined);
  useLayoutEffect(() => {
    if (!managedVisible) return;
    const controller = new AbortController();
    foregroundReadSignal.current = controller.signal;
    return () => {
      foregroundReadSignal.current = undefined;
      controller.abort();
    };
  }, [managedVisible]);

  const [previewSelection, setPreviewSelection] = useState<PreviewSelection | null>(null);
  function changeSiteView(view: SiteView) {
    if (view === 'site' && siteView !== 'site') setPreviewSelection(null);
    cancelPageRead();
    setSiteView(view);
  }

  useEffect(() => {
    if (!hasDrafts && !siteDraft && !shellDraft && !receiptRecovery && receiptDrafts.length === 0) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [hasDrafts, siteDraft, shellDraft, receiptRecovery, receiptDrafts]);

  const siteVisible = siteView !== 'editor';
  const shouldReadSite = siteVisible || projectRevision?.integrity.byteDomain === SITE_PROJECT_PROFILE;
  useEffect(() => {
    if (managed?.visible === false || !projectRevision || !token || !shouldReadSite || siteRead?.revisionId === projectRevision.id) return;
    let current = true;
    const revisionId = projectRevision.id;
    void readSite(token, projectRevision).then(({ site, shell }) => {
      if (current) setSiteRead({ revisionId, kind: 'ready', snapshot: site, shell });
    }, () => {
      if (current) setSiteRead({ revisionId, kind: 'error', snapshot: null, shell: null });
    });
    return () => { current = false; };
  }, [projectRevision, token, siteRead, shouldReadSite, managed?.visible]);

  // Advance only the list for the snapshot that this tab wrote. A listing
  // refreshed from another revision is never relabelled with our receipt.
  function advanceProject(revision: Confirmed['revision'], updated?: { confirmed: Confirmed; title: string }) {
    setDocumentList(previous => {
      if (previous.kind !== 'ready' || !projectRevision) return previous;
      const pages = previous.documents.filter(doc => doc.revision.projectId === revision.projectId);
      if (!pages.length || pages.some(doc => doc.revision.id !== projectRevision.id)) return previous;
      const next = previous.documents.map(doc => doc.revision.projectId !== revision.projectId ? doc
        : updated?.confirmed.documentId === doc.documentId ? { ...updated.confirmed, title: updated.title } : { ...doc, revision });
      if (updated && !pages.some(doc => doc.documentId === updated.confirmed.documentId)) {
        next.push({ ...updated.confirmed, title: updated.title });
      }
      return { kind: 'ready', documents: next, truncated: previous.truncated };
    });
    setProjectRevision(revision);
    // A write during list recovery needs a new list after the confirmed commit.
    if (managed && documentList.kind === 'loading') void refreshDocuments(token);
  }

  async function authorize(password: string) {
    if (loggingIn) return;
    setLoggingIn(true);
    setLoginError('');
    try {
      const candidate = await loginWithPassword(password);
      setSession(candidate);
      setExpiredToken(undefined);
      void refreshDocuments(candidate.handle);
    } catch (error) { setLoginError(accessErrorCode(error)); }
    finally { setLoggingIn(false); }
  }

  async function replaceSession(password: string) {
    if (!session || writing.current || writingReceipt || reauth === 'checking' || signingOut) return;
    cancelPageRead();
    setReauth('checking');
    let candidate: BrowserSession | undefined;
    try {
      candidate = await loginWithPassword(password);
      // Workspace can have an uncertain Create before there is a document to read.
      if (candidate.accountTag !== session.accountTag) throw Error('C_WEB_REAUTH');
      if (confirmed) {
        const response = await openPage(await dispatch(candidate.handle, readPage(confirmed)), confirmed);
        if (response.confirmed.revisionId !== confirmed.revisionId || response.confirmed.sha256 !== confirmed.sha256
          || !sameContext(response.confirmed.context, confirmed.context)) throw Error('C_WEB_REAUTH');
      }
      await logoutSession(token);
      setSession(candidate);
      setExpiredToken(undefined);
      setSiteRead(previous => previous?.kind === 'error' ? undefined : previous);
      setReauth('accepted');
      if (!confirmed && !managed) void refreshDocuments(candidate.handle);
    } catch (error) {
      if (candidate) await logoutSession(candidate.handle).catch(() => { /* Unused lease expires on the server. */ });
      setReauthError(candidate ? confirmed ? 'C_REAUTH_PIN' : 'C_REAUTH_WORKSPACE' : accessErrorCode(error));
      setReauth('denied');
    }
  }

  function updateDocument(id: string, changes: Partial<OpenDocument>) {
    setOpened(previous => {
      const doc = previous.get(id);
      return doc ? new Map(previous).set(id, { ...doc, ...changes }) : previous;
    });
  }

  function showDocument(document: Confirmed, page: EditableWebPage, savedPayload = JSON.stringify(page)) {
    setOpened(previous => new Map(previous).set(document.documentId, {
      confirmed: document, initial: page, accepted: page, draft: null, savedPayload, savedTitle: page.hero.heading,
    }));
    setActiveId(document.documentId);
    setReauth('idle');
  }

  function acknowledge(revision:Confirmed['revision'], firstDocument?:string) {
    if (!unifiedEnabled) return;
    invalidateWorkspaceList();
    const receipt={revision,firstDocument,date:Date.now()};
    if (managed) managed.acknowledge(receipt);
    else setLibraryReceipt(receipt);
  }

  async function write(command: Command, reconcile = false) {
    if (writing.current || pageRead.current !== null || needsReauth || reauth === 'checking' || signingOut || receiptExpired
      || (reconcile ? pending !== command : pending !== null)) return;
    invalidateWorkspaceList();
    writing.current = true;
    setRetryHeading(null);
    const sentDraft = reconcile ? submittedSiteDraft : siteDraft;
    if (command.op === SITE_WRITE && !reconcile) setSubmittedSiteDraft(sentDraft);
    const sentShell = reconcile ? submittedShellDraft : shellDraft;
    if (command.op === SHELL_WRITE && !reconcile) setSubmittedShellDraft(sentShell);
    setReceiptRecovery({ kind: 'writing', command });
    setOperationProof(null);
    setRecoveryError(false);
    setLastWrite(command.op);
    setRecovered(false);
    try {
      const response = await dispatch(token, command, reconcile);
      if (response.kind === 'session-expired') {
        setExpiredToken(token);
        if (response.notAdmitted) {
          if (unifiedEnabled && !managed && command.op === CREATE_WEB_PAGE_PROJECT) setCreateAwaitingReauth(true);
          setReceiptRecovery(null);
          setSubmittedSiteDraft(null);
          setSubmittedShellDraft(null);
          if (command.op === HEADING_APPLY) {
            setRetryHeading(command);
            setStatus('ai-auth-refused');
          } else setStatus(confirmed ? 'opened' : 'idle');
        } else setReceiptRecovery({ kind: 'unknown', command });
        return;
      }
      if (response.kind === 'receipt-expired') {
        setReceiptRecovery({ kind: 'expired', command });
        return;
      }
      if (response.kind === 'not-admitted') {
        setReceiptRecovery(null);
        setSubmittedSiteDraft(null);
        setSubmittedShellDraft(null);
        if (command.op === HEADING_APPLY) setRetryHeading(command);
        setStatus(command.op === HEADING_APPLY ? 'ai-capacity' : 'site-capacity');
        return;
      }
      if (response.kind === 'conflict') {
        setReceiptRecovery(null);
        setStatus(response.reason === 'EXPECTED_REVISION_MISMATCH' ? 'conflict' : 'write-rejected');
        return;
      }
      if (response.kind === 'invalid') {
        setReceiptRecovery(null);
        setStatus(command.op === HEADING_APPLY ? response.code === 'APPROVAL_EXPIRED' ? 'ai-expired' : 'ai-stopped' : 'invalid');
        return;
      }
      if (command.op === HEADING_APPLY) {
        const result = await confirmHeadingSave(response, command);
        const doc = opened.get(result.documentId);
        if (!doc || !sameContext(result.context, doc.confirmed.context)) throw Error('AI_RECEIPT_CONTEXT');
        const { before, after } = command.approval.scopeDiff;
        const heading = { revisionId: result.revisionId, before, after };
        const saved = validateEditablePage(doc.savedPayload);
        if (!saved.valid || saved.value.hero.heading !== before) throw Error('AI_LOCAL_BASE');
        const savedPayload = JSON.stringify(syncConfirmedHeading(saved.value, heading));
        setOpened(previous => {
          const current = previous.get(result.documentId);
          if (!current) return previous;
          const accepted = rebaseConfirmedHeading(current.accepted, heading);
          const draft = accepted !== current.accepted && current.draft?.hero
            ? { ...current.draft, hero: syncConfirmedHeading(current.draft.hero, heading) } : current.draft;
          return new Map(previous).set(result.documentId, { ...current,
            accepted, draft, savedPayload, confirmed: result, savedTitle: after, confirmedHeading: heading });
        });
        advanceProject(result.revision, { confirmed: result, title: after });
        acknowledge(result.revision);
        setReceiptRecovery(null); setStatus('saved'); setRecovered(reconcile);
        return;
      }
      if (command.op === SHELL_WRITE) {
        const result = confirmShellSave(response, command);
        if (!confirmedSite?.snapshot) throw Error('SHELL_SITE_PIN');
        setSiteRead({ revisionId: result.revision.id, kind: 'ready', snapshot: confirmedSite.snapshot, shell: result.shell });
        setShellDraft(current => current === sentShell ? null : current);
        setShellConfirmed(false);
        setSubmittedShellDraft(null);
        advanceProject(result.revision);
        acknowledge(result.revision);
        setReceiptRecovery(null); setStatus('saved'); setRecovered(reconcile);
        return;
      }
      if (command.op === SITE_WRITE) {
        const result = confirmSiteSave(response, command);
        const documents = siteDocuments;
        if (documents.length !== result.site.pages.length || result.site.pages.some(page =>
          !documents.some(doc => doc.documentId === page.documentId && doc.revisionId === page.revisionId && doc.sha256 === page.sha256))) {
          throw Error('SITE_RECEIPT_DOCUMENT_PINS');
        }
        setSiteRead({ revisionId: result.revision.id, kind: 'ready', snapshot: result.site, shell: confirmedSite?.shell ?? null });
        setSiteDraft(current => current === sentDraft ? null : current);
        setSubmittedSiteDraft(null);
        advanceProject(result.revision);
        acknowledge(result.revision);
        setReceiptRecovery(null); setStatus('saved'); setRecovered(reconcile);
        return;
      }
      const result = await confirmSave(response, command);
      const previous = opened.get(result.documentId)?.confirmed;
      if (previous && !sameContext(result.context, previous.context)
        && !(command.op === SAVE_COMPONENT_PAGE && previous.context.contract === '0.1' && result.context.contract === '0.2')) {
        throw Error('C_WEB_CONTEXT_CHANGED');
      }
      acknowledge(result.revision, command.op===CREATE_WEB_PAGE_PROJECT?result.documentId:undefined);
      if (command.op === CREATE_WEB_PAGE_PROJECT) {
        setCreateTitle('');
        void refreshDocuments(token);
      } else {
        const payload: string = JSON.parse(command.bytes).payload;
        const saved = validateEditablePage(payload);
        if (!saved.valid) throw Error('C_WEB_INVALID_RESULT');
        if (isWebPageSave(command.op)) {
          if (!opened.has(result.documentId)) throw Error('C_WEB_DOCUMENT_NOT_OPEN');
          updateDocument(result.documentId, { confirmed: result, savedPayload: payload, savedTitle: saved.value.hero.heading });
        } else if (command.op === ADD_WEB_PAGE_DOCUMENT) {
          if (projectPages.has(result.documentId)) throw Error('C_WEB_DOCUMENT_ALREADY_PRESENT');
          showDocument(result, saved.value, payload);
        }
        advanceProject(result.revision, { confirmed: result, title: saved.value.hero.heading });
      }
      setReceiptRecovery(null);
      setStatus('saved');
      setRecovered(reconcile);
    } catch {
      invalidateWorkspaceList();
      setReceiptRecovery({ kind: 'unknown', command });
    } finally {
      writing.current = false;
    }
  }

  async function verifyExpiredOperation(trigger: HTMLButtonElement) {
    if (receiptRecovery?.kind !== 'expired' || writing.current || pageRead.current !== null
      || needsReauth || reauth === 'checking' || signingOut) return;
    invalidateWorkspaceList();
    writing.current = true;
    const startedWithFocus = document.activeElement === trigger;
    setCheckingRecovery(true);
    setRecoveryError(false);
    try {
      const proof = await recoverOperation(token, receiptRecovery.command);
      if (proof === 'session-expired') {
        setExpiredToken(token);
        return;
      }
      focusProofStatus.current = startedWithFocus && (document.activeElement === trigger || document.activeElement === document.body);
      setOperationProof(proof);
      setReceiptRecovery(null);
      if (proof.kind === 'committed') {
        if (receiptRecovery.command.op === CREATE_WEB_PAGE_PROJECT) setCreateTitle('');
        acknowledge(proof.revision, receiptRecovery.command.op === CREATE_WEB_PAGE_PROJECT ? proof.documentId : undefined);
      } else invalidateWorkspaceList();
      void refreshDocuments(token, true);
    } catch {
      setRecoveryError(true);
    } finally {
      writing.current = false;
      setCheckingRecovery(false);
    }
  }

  async function refreshDocuments(currentToken: string, background = false, reuse?: BrowserSession) {
    // A ready Workspace keeps its cards during navigation refresh. Retry in
    // the error state always starts a new read.
    const currentRefresh = workspaceRefresh.current;
    if (reuse && currentRefresh?.session === reuse && currentRefresh.request === listRequest.current) return;
    const request = ++listRequest.current;
    if (reuse) workspaceRefresh.current = { session: reuse, request };
    if (!background || managed) setDocumentList({ kind: 'loading' });
    try {
      const list = await listDocuments(currentToken);
      if (request === listRequest.current) setDocumentList(confirmedDocumentList(list, managedProjectId));
    } catch (error) {
      if (request !== listRequest.current) return;
      setDocumentList({ kind: 'error' });
      if (error instanceof Error && error.message === 'C_WEB_SESSION') setExpiredToken(currentToken);
    } finally {
      if (workspaceRefresh.current?.request === request) workspaceRefresh.current = null;
    }
  }

  async function reopen(locator: Locator, listing?: WebPageDocumentSummary, view: SiteView = 'editor', inEditorPreview = false, startingProject = false) {
    if (writing.current || pending || needsReauth || reauth === 'checking' || signingOut) return;
    const signal = foregroundReadSignal.current;
    if (managed && !signal) return;
    const previous = startingProject ? 'idle' : status;
    const intent = Symbol();
    const route = siteView === 'site' ? window.location.hash : undefined;
    const isCurrent = () => pageRead.current === intent && !signal?.aborted && (route === undefined || route === window.location.hash);
    pageRead.current = intent;
    setReadingPage(true);
    try {
      const response = await dispatch(token, readPage(locator), false, signal);
      if (!isCurrent()) return;
      if (response.kind === 'session-expired') {
        setExpiredToken(token);
        if (managed && !confirmed) setStatus('denied');
        setRecovered(false);
        return;
      }
      const result = await openPage(response, locator);
      if (!isCurrent()) return;
      if (listing && (result.confirmed.revisionId !== listing.revisionId || result.confirmed.sha256 !== listing.sha256)) {
        throw Error('C_WEB_LIST_REVISION');
      }
      showDocument(result.confirmed, result.page);
      if (startingProject || !projectRevision) {
        setProjectRevision(result.confirmed.revision);
        setProjectName(result.projectName);
      }
      setWorkspaceOpen(false);
      setEditorPreviewTarget(inEditorPreview ? result.confirmed.documentId : undefined);
      setSiteView(view);
      setRecovered(false);
      setStatus(previous === 'conflict' || previous === 'write-rejected' ? previous : 'opened');
    } catch {
      if (isCurrent()) {
        setRecovered(false);
        setStatus(previous === 'conflict' || previous === 'write-rejected' ? previous : 'denied');
      }
    } finally {
      if (pageRead.current === intent) cancelPageRead();
    }
  }

  function selectPage(doc: WebPageDocumentSummary, inPreview = false, openEditor = false) {
    if (!projectRevision || doc.revision.projectId !== projectRevision.projectId
      || writing.current || pending || needsReauth || reauth === 'checking' || signingOut) return;
    cancelPageRead();
    if (!openEditor && doc.documentId === activeId) return;
    const view = openEditor ? 'editor' : siteView;
    const openedPage = opened.get(doc.documentId);
    if (openedPage) {
      if (openEditor && (doc.revision.id !== projectRevision.id || openedPage.confirmed.revisionId !== doc.revisionId
        || openedPage.confirmed.sha256 !== doc.sha256)) {
        setStatus('denied');
        return;
      }
      setActiveId(doc.documentId);
      setRecovered(false);
      setReauth('idle');
      setStatus(status === 'conflict' || status === 'write-rejected' ? status : 'opened');
      setEditorPreviewTarget(inPreview ? doc.documentId : undefined);
      setSiteView(view);
    } else {
      // A listing can observe another writer. Select from the project's pinned
      // snapshot so switching pages does not advance CAS for local drafts.
      const sameRevision = doc.revision.id === projectRevision.id;
      if (openEditor && !sameRevision) { setStatus('denied'); return; }
      void reopen({ revision: projectRevision, documentId: doc.documentId }, sameRevision ? doc : undefined, view, inPreview);
    }
  }

  function reopenReference(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    cancelPageRead();
    const locator = parseLocator(locatorText);
    if (!locator) { setStatus('invalid'); return; }
    void reopen(locator);
  }

  function recoverWorkspace() {
    if ((!receiptExpired && !(managed && operationProof)) || !projectRevision
      || needsReauth || reauth === 'checking' || signingOut || writing.current) return;
    if (managed && receiptExpired) { back(); return; }
    if (hasDrafts || siteDraft || shellDraft) {
      const projectId = projectRevision.projectId;
      const recovery: ReceiptDraft = { projectId, structure: siteDraft, shell: shellDraft,
        edits: edits.map(edit => {
          const doc = opened.get(edit.documentId)!;
          return { ...edit, revisionId: doc.confirmed.revisionId, applied: doc.accepted, draft: doc.draft };
        }),
      };
      if (managed) managed.saveReceiptDraft(recovery);
      else setReceiptDrafts(previous => [...previous, recovery]);
    }
    leaveWorkspace();
  }

  const hasLocalWork = Boolean(receiptRecovery || hasDrafts || siteDraft || shellDraft);
  const libraryBlocked = writingReceipt || checkingRecovery || reauth === 'checking' || signingOut;

  function back() {
    if (libraryBlocked) return;
    cancelPageRead();
    if (receiptExpired && !managed && !libraryEnabled) { recoverWorkspace(); return; }
    if (managed) { managed.back(); return; }
    if (libraryEnabled) {
      setWorkspaceOpen(true);
      void refreshDocuments(token);
      return;
    }
    requestWorkspaceTransition();
  }

  function resumeStudio() {
    setWorkspaceOpen(false);
    requestAnimationFrame(() => document.querySelector<HTMLElement>('.live-studio-host .ze-identity h1, .live-studio-host .live-site h1')?.focus());
  }

  function requestWorkspaceTransition(target: LibraryDestination | null = null) {
    if (libraryBlocked) return;
    cancelPageRead();
    if (hasLocalWork) {
      setDestination(target);
      setLeaving('workspace');
      return;
    }
    leaveWorkspace(target);
  }

  function createFromLibrary(heading: string) {
    if (locked || receiptExpired) return false;
    const result = validateEditablePage(JSON.stringify({ ...eventPage, hero:{ ...eventPage.hero, heading } }));
    if (!result.valid || result.value.version !== '0.1') return false;
    const payload=JSON.stringify(result.value);
    if (unifiedEnabled && !managed) {
      setCreateAwaitingReauth(false);
      void write(createProject(payload));
    }
    else requestWorkspaceTransition({ kind:'create', payload });
    return true;
  }

  function leaveWorkspace(target: LibraryDestination | null = destination) {
    cancelPageRead();
    // A parked Studio owns its unfinished write. Closing it would lose the command.
    if (managed) { if (!receiptRecovery) managed.close(); return; }
    setLeaving(null); setDestination(null); setWorkspaceOpen(true);
    if (confirmed) setLocatorText(JSON.stringify({ revision: confirmed.revision, documentId: confirmed.documentId }));
    setReceiptRecovery(previous => previous?.kind === 'expired' ? previous : null);
    setLastWrite(undefined); setOpened(new Map()); setActiveId(undefined); setProjectRevision(undefined);
    setProjectName(undefined); setRetryHeading(null);
    setSiteView('editor'); setSiteDraft(null); setSubmittedSiteDraft(null); setSiteRead(undefined);
    setShellDraft(null); setSubmittedShellDraft(null); setShellConfirmed(false); setEditorPreviewTarget(undefined);
    setRecovered(false); setReauth('idle'); setStatus('idle');
    if (target?.kind === 'open') setWorkspaceRead(target.doc);
    else if (target?.kind === 'create') void write(createProject(target.payload));
    else void refreshDocuments(token);
  }

  useEffect(() => {
    if (!workspaceRead) return;
    setWorkspaceRead(undefined);
    void reopen(workspaceRead, workspaceRead, 'editor', false, true);
  }, [workspaceRead]);

  async function signOut() {
    if (signingOut || writing.current || reauth === 'checking') return;
    cancelPageRead();
    setSigningOut(true);
    setLogoutError(false);
    try {
      await logoutSession(token);
      onSignedOut();
    } catch {
      setSigningOut(false);
      setLogoutError(true);
    }
  }

  const logout = managed ? <button className="z-button" type="button" disabled={libraryBlocked || Boolean(receiptRecovery)}
    onClick={()=>requestWorkspaceTransition()}>Закрыть Studio проекта</button> : <button className="z-button" type="button"
    disabled={signingOut || writingReceipt || checkingRecovery || reauth === 'checking'} onClick={() => {
      cancelPageRead();
      setLogoutError(false);
      setLeaving('logout');
    }}>Выйти из сессии</button>;
  const leavingWorkspace = leaving === 'workspace';
  const leaveTitle = (libraryEnabled || managed) && leavingWorkspace
    ? destination?.kind === 'open' ? 'Переключить проект?' : destination?.kind === 'create' ? 'Закрыть проект и создать новый?' : 'Закрыть проект в Studio?'
    : leavingWorkspace ? 'Выйти в Мои документы?' : 'Выйти из сессии?';
  const leaveDialog = <Modal title={leaveTitle}
    open={leaving !== null} onClose={() => { if (!signingOut) { setLeaving(null); setDestination(null); } }}
    dismissLabel={libraryEnabled && workspaceOpen ? 'Остаться в Workspace' : 'Вернуться к редактированию'}
    returnFocusSelector=".live-library-main h1, .live-site h1, .ze-identity h1, .zs-live-workspace h1">
    <div className="z-modal-body live-leave">
      {!leavingWorkspace && <ExpiredReceiptDrafts drafts={receiptDrafts} />}
      {pending && <p>Исход сохранения останется неизвестным. После выхода сверить этот receipt из вкладки будет невозможно.</p>}
      {hasDrafts && <>
        <p>{draftLifetime} После выхода несохранённые правки будут потеряны.</p>
        <ul aria-label="Изменённые страницы">{edits.map(edit => <li key={edit.documentId}>
          {edit.title} <code>{edit.documentId}</code>
        </li>)}</ul>
      </>}
      {siteDraft && <p>Черновик структуры хранится в этой вкладке. После выхода он будет потерян.</p>}
      {shellDraft && <p>В этой вкладке есть черновик общей оболочки. Скопируйте его перед выходом.</p>}
      {(siteDraft || shellDraft || hasDrafts) && <CopyProjectEdits edits={edits} structure={siteDraft} shell={shellDraft} />}
      {logoutError && <p role="alert">Не удалось подтвердить выход. Повторите попытку.</p>}
      <button type="button" className="z-button" disabled={signingOut}
        onClick={leavingWorkspace ? () => leaveWorkspace() : () => { void signOut(); }}>
        {hasDrafts || siteDraft || shellDraft ? 'Выйти и удалить черновики' : pending ? 'Выйти без проверки receipt' : 'Подтвердить выход'}
      </button>
    </div>
  </Modal>;

  const siteDocuments = projectRevision && documentList.kind === 'ready'
    ? (projects.get(projectRevision.projectId) ?? []).filter(doc => doc.revision.id === projectRevision.id)
    : [];
  const siteComplete = documentList.kind === 'ready' && !documentList.truncated
    && siteDocuments.length === projectPages.size && siteDocuments.length > 0;
  const confirmedSite = siteRead && siteRead.revisionId === projectRevision?.id ? siteRead : undefined;

  const edited = active ? isEdited(active) : false;
  const writingSite = lastWrite === SITE_WRITE;
  const writingShell = lastWrite === SHELL_WRITE;
  const writingHeading = lastWrite === HEADING_APPLY;
  const shellHasNewerEdits = writingShell && !receiptRecovery && !needsReauth && status === 'saved' && shellDraft !== null;
  const display: DisplayStatus = readingPage || writingReceipt ? 'busy'
    : receiptExpired ? 'receipt-expired'
    : receiptRecovery?.kind === 'unknown' ? 'unknown'
    : needsReauth ? 'auth-required'
    : shellHasNewerEdits || (siteView === 'editor' && !writingShell && edited && (status === 'saved' || status === 'opened')) ? 'dirty' : status;
  const hideStatus = display === 'idle' || siteVisible && (display === 'opened' || display === 'saved' && (!writingSite || siteDraft));
  let statusText = labels[display];
  if (readingPage) statusText = 'Открываем страницу…';
  if (display === 'dirty') statusText = active?.draft ? 'Черновик' : 'Применено в сессии';
  if (display === 'busy' && pending) statusText = writingSite ? 'Сохраняем структуру…' : 'Сохранение…';
  if (display === 'saved' && writingSite) statusText = 'Структура сохранена';
  if (display === 'saved' && writingShell) statusText = 'Общая оболочка сохранена';
  if (shellHasNewerEdits) statusText = 'Черновик оболочки · предыдущая версия сохранена';
  if (writingShell && display === 'busy' && pending) statusText = 'Сохраняем общую оболочку…';
  if (writingHeading && !receiptRecovery && !needsReauth && status === 'saved') statusText = edited
    ? 'Заголовок AI сохранён. Остальные правки остались в этой вкладке.' : 'Заголовок AI сохранён.';
  const createRefused = lastWrite === CREATE_WEB_PAGE_PROJECT && display === 'site-capacity';
  if (createRefused) statusText = 'Очередь занята. Проект не создан. Откройте «Создать проект», чтобы повторить с прежним названием.';
  if (lastWrite && isWebPageSave(lastWrite) && display === 'site-capacity') statusText = 'Очередь занята. Правки этой страницы сохранены во вкладке. Нажмите «Сохранить» ещё раз.';
  if (writingShell && display === 'site-capacity') statusText = 'Очередь занята. Правки остались в этой вкладке. Нажмите «Сохранить Site Shell» ещё раз.';
  if (recovered && !writingHeading && !readingPage && !needsReauth) {
    statusText = writingShell ? (shellHasNewerEdits ? 'Черновик оболочки · предыдущая версия подтверждена по receipt' : 'Общая оболочка сохранена · результат восстановлен по receipt')
      : writingSite ? 'Структура сохранена · результат восстановлен по receipt'
      : edited ? 'Изменено · предыдущая ревизия подтверждена по receipt' : 'Сохранено · результат восстановлен по receipt';
  }
  if (writingHeading && recovered && !receiptRecovery && !needsReauth && status === 'saved') statusText += ' Результат восстановлен по receipt.';
  const message = hideStatus ? null : <p className="live-status" data-state={display} role="status" data-testid="storage-status" tabIndex={-1}>{statusText}</p>;
  const reauthorization = managed?.visible !== false && (!managed || Boolean(confirmed) || needsReauth) && <details>
    <summary ref={createAwaitingReauth ? createReauthSummary : undefined}>Повторная авторизация</summary>
    <DevPasswordForm action="Обновить сессию" busy={reauth === 'checking'}
      disabled={writingReceipt || checkingRecovery || signingOut} error={reauth === 'denied' ? reauthError : ''}
      onSubmit={replaceSession} onChange={() => { if (reauth === 'denied') setReauth('idle'); }} />
    <p aria-live="polite">{reauth === 'accepted' ? confirmed ? 'Сессия обновлена для владельца этой ревизии.' : 'Сессия Workspace обновлена.' : ''}</p>
  </details>;
  const authNotice = needsReauth && display !== 'auth-required' && <p role="status">Сессия недействительна. Введите пароль в разделе «Повторная авторизация».</p>;
  const recoveryButton = (receiptExpired || managed && operationProof) && confirmed && <button type="button" className="z-button"
    disabled={needsReauth || reauth === 'checking' || signingOut || checkingRecovery} onClick={recoverWorkspace}>К моим документам</button>;
  const locked = signingOut || checkingRecovery || Boolean(pending) || needsReauth || reauth === 'checking';
  const reconciliation = pending && receiptRecovery?.kind === 'unknown'
    ? <button type="button" className="z-button" disabled={reauth === 'checking' || needsReauth} onClick={event => {
      const { currentTarget: button } = event;
      const surface = pending.op === HEADING_APPLY && document.activeElement === button
        ? button.closest('.live-save, .live-site, .live-project-library, .zs-live-workspace') : null;
      surface?.querySelector<HTMLElement>('[data-testid="storage-status"]')?.focus();
      void write(pending, true);
    }}>Проверить receipt</button> : null;
  const studioTarget=managed?.target;
  const studioReport=managed?.report;
  useEffect(() => {
    if (managedVisible && !needsReauth && documentList.kind !== 'ready') void refreshDocuments(token);
    // A visibility or lease transition may retry once. An error in the current
    // context is retried explicitly, without starting a loop.
  }, [managedVisible, token]);
  useEffect(()=>{
    if(!studioTarget || !managedVisible || projectRevision || needsReauth || status === 'denied') return;
    // The document pin and the list are independent. A list failure must not
    // prevent the editor from reading the original document.
    void reopen(studioTarget.locator,studioTarget.doc,studioTarget.view,false,true);
  },[studioTarget, managedVisible, token, projectRevision]);
  const listUnavailable = Boolean(managed) && documentList.kind !== 'ready';
  const listBusy = documentList.kind === 'loading';
  const documentListFeedback = managed && (listUnavailable || listRetryRequested) && <>
    <p role={documentList.kind === 'error' ? 'alert' : 'status'}>
      {documentList.kind === 'error' ? 'Не удалось загрузить список страниц этой Studio.'
        : listBusy ? 'Загружаем список страниц этой Studio…'
        : documentList.kind === 'ready' ? 'Список страниц этой Studio загружен.'
        : 'Список страниц этой Studio ещё не подтверждён.'}
    </p>
    <button type="button" className="z-button" aria-disabled={locked || listBusy} onClick={() => {
      if (locked || listBusy) return;
      setListRetryRequested(true);
      void refreshDocuments(token);
    }}>Повторить чтение списка страниц</button>
  </>;
  const workspaceList = documentList.kind === 'cancelled' ? { kind: 'idle' as const } : documentList;
  const draftWork=Boolean(hasDrafts || siteDraft || shellDraft);
  useEffect(()=>{
    if(studioTarget && studioReport) studioReport(studioTarget.locator.revision.projectId,{
      dirty:draftWork,protectedWork:hasLocalWork||libraryBlocked,busy:libraryBlocked,
    });
  },[studioTarget,studioReport,draftWork,hasLocalWork,libraryBlocked]);
  const recoveryFeedback = <>
    {receiptExpired && <button type="button" className="z-button"
      aria-disabled={locked || readingPage} onClick={event => void verifyExpiredOperation(event.currentTarget)}>Сверить исходную операцию</button>}
    {(receiptExpired || operationProof) && <p role="status" tabIndex={-1} ref={proofStatus} className="z-preserve">
      {operationProof?.kind === 'committed' ? <>Исходная операция подтверждена. Проект <code>{operationProof.revision.projectId}</code>, ревизия <code>{operationProof.revision.id}</code>
        {operationProof.documentId && <>, документ <code>{operationProof.documentId}</code></>}.</>
        : operationProof?.kind === 'rejected' ? 'Подтверждено: исходная операция отклонена. Записи не было.'
        : checkingRecovery ? 'Сверяем исходную операцию…'
        : recoveryError ? 'Не удалось подтвердить исходную операцию. Повторите сверку.' : null}
    </p>}
  </>;
  if (!session) return <StudioDocumentWorkspace>
    <DevPasswordForm action="Войти" disabled={false} busy={loggingIn} error={loginError}
      onSubmit={authorize} onChange={() => setLoginError('')} />
  </StudioDocumentWorkspace>;
  const libraryFeedback = display === 'saved' && lastWrite === CREATE_WEB_PAGE_PROJECT
    ? <p className="live-status" data-state="saved" role="status">Проект создан.</p>
    : recovered ? message : display === 'opened' || display === 'dirty' || display === 'saved' ? null : message;
  if(unifiedEnabled && !managed) return <Library token={token} createTitle={createTitle} onCreateTitleChange={setCreateTitle} requiresReauth={needsReauth}
    restoreCreate={createAwaitingReauth && reauth === 'accepted' && !locked && !receiptExpired}
    onCancelCreate={() => { setCreateAwaitingReauth(false); setCreateTitle(''); }}
    documents={documentList.kind==='ready'?documentList.documents:[]} listState={workspaceList.kind}
    truncated={documentList.kind==='ready'&&documentList.truncated}
    busy={locked} createBlocked={receiptExpired} refresh={()=>void refreshDocuments(token,true,documentList.kind==='ready'?session:undefined)}
    feedback={<>{libraryFeedback}{authNotice}{reconciliation}{needsReauth && reauthorization}{recoveryFeedback}<ExpiredReceiptDrafts drafts={receiptDrafts} />{leaveDialog}</>} create={createFromLibrary}
    signOut={()=>{setLogoutError(false);setLeaving('logout')}} receipt={libraryReceipt}
    studio={(target,visible,projectName,back,close,report,acknowledgeReceipt)=><Pilot onSignedOut={onSignedOut}
      managed={{target,visible,projectName,session,list:documentList,updateSession:setSession,back,close,report,acknowledge:acknowledgeReceipt,invalidateWorkspaceList,
        receiptDrafts, saveReceiptDraft:draft=>{setReceiptDrafts(previous=>[...previous,draft]);void refreshDocuments(token,true);}}}/>}/>;
  if(!active && managed) return <StudioDocumentWorkspace actions={<div className="zs-row">
    <button className="z-button" type="button" disabled={libraryBlocked} onClick={managed.back}>В библиотеку</button>{logout}</div>}>
    {display === 'idle' ? <p role="status">Открываем страницу…</p> : message}{authNotice}{reauthorization}{status==='denied'&&<button type="button" className="z-button" disabled={locked || readingPage}
      onClick={()=>void reopen(managed.target.locator,managed.target.doc,managed.target.view,false,true)}>Повторить открытие</button>}
  </StudioDocumentWorkspace>;
  const historicalRevisionForm = <details className="live-reference"><summary>Открыть историческую ревизию</summary>
    <form onSubmit={reopenReference}>
      <label htmlFor="pilot-reopen">Ссылка на ревизию</label>
      <textarea id="pilot-reopen" maxLength={1024} value={locatorText} onChange={e => setLocatorText(e.target.value)} />
      <button type="submit" className="z-button" disabled={libraryEnabled ? libraryBlocked || Boolean(pending) : locked}>Открыть ревизию</button>
    </form>
  </details>;
  const library = libraryEnabled && <ProjectLibrary source={workspaceList} groups={projects} preferences={libraryPreferences}
    onPreferences={setLibraryPreferences} blocked={libraryBlocked} createBlocked={locked || receiptExpired} currentId={projectRevision?.projectId}
    currentTitle={active?.savedTitle} projectName={projectName} hasLocalWork={hasLocalWork} onOpen={doc => requestWorkspaceTransition({kind:'open',doc})}
    onResume={resumeStudio} onCloseProject={() => requestWorkspaceTransition()}
    onCreate={createFromLibrary} onRefresh={() => void refreshDocuments(token)} actions={<>{libraryFeedback}{authNotice}{reconciliation}{needsReauth && reauthorization}{recoveryFeedback}{logout}<ExpiredReceiptDrafts drafts={receiptDrafts} /></>}>
    {!active && historicalRevisionForm}
  </ProjectLibrary>;
  if (!active && libraryEnabled) return <>{library}{leaveDialog}</>;
  if (!active) return <StudioDocumentWorkspace actions={<div className="zs-row live-actions">
    <button className="z-button z-primary" type="button" disabled={locked || readingPage || receiptExpired}
      onClick={() => void write(createProject(JSON.stringify(eventPage)))}><Glyph name="plus" />Создать проект сайта</button>
    {message}{authNotice}{reconciliation}{logout}
  </div>}>
    {reauthorization}
    {recoveryFeedback}
    <ExpiredReceiptDrafts drafts={receiptDrafts} />
    <section className="zs-work live-documents" aria-label="Мои документы" aria-busy={documentList.kind === 'loading'}>
      <header><h2>Проекты</h2>
      <button className="z-button" type="button" disabled={documentList.kind === 'loading' || locked}
        onClick={() => void refreshDocuments(token)}>Обновить список</button></header>
      <div aria-live="polite">
        {documentList.kind === 'loading' && <p>Загружаем документы…</p>}
        {documentList.kind === 'error' && <p>Не удалось загрузить документы. Проверьте сессию и повторите чтение.</p>}
        {documentList.kind === 'ready' && (documentList.documents.length === 0
          ? <p>У вас пока нет документов.</p>
          : [...projects].map(([id, pages], index) => <section key={id} aria-label={'Проект сайта ' + (index + 1)}>
            <h3><Glyph name="folder" />Проект сайта {index + 1}</h3>
            <button className="z-button live-open-structure" type="button" disabled={locked}
              onClick={() => void reopen(pages[0], pages[0], 'structure')}>Открыть структуру сайта</button>
            <ul className="live-document-cards">{pages.map(doc => <li key={doc.documentId}>
              <button className="z-button" type="button" disabled={locked} onClick={() => void reopen(doc, doc)}>
                <Glyph name="page" /><span>{doc.title}</span><Glyph name="forward" />
              </button>
            </li>)}</ul>
          </section>))}
        {documentList.kind === 'ready' && documentList.truncated && <p>Показана часть документов. Доступ по сохранённой ссылке остаётся доступен.</p>}
      </div>
    </section>
    {historicalRevisionForm}
    {leaveDialog}
  </StudioDocumentWorkspace>;

  const writeBlocked = locked || readingPage || status === 'conflict' || status === 'write-rejected' || receiptExpired;
  function applyHeading(command: HeadingCommand) {
    const { pin, scopeDiff, expiresAt } = command.approval;
    if (managed?.visible === false || writeBlocked || writing.current || localHeadingConflict || confirmed?.documentId !== pin.documentId
      || confirmed.revisionId !== pin.documentRevisionId || confirmed.sha256 !== pin.sha256
      || active?.savedTitle !== scopeDiff.before || projectRevision?.id !== pin.projectRevision.id
      || projectRevision.integrity.value !== pin.projectRevision.integrity.value) return false;
    if (Date.now() >= expiresAt) { setRetryHeading(null); setStatus('ai-expired'); return true; }
    if (rebaseConfirmedHeading(active.accepted, { revisionId: pin.documentRevisionId, ...scopeDiff }) === active.accepted) {
      setRetryHeading(null); setStatus('ai-stopped'); return true;
    }
    void write(command);
    requestAnimationFrame(() => studioSave.current?.querySelector<HTMLElement>('[data-testid="storage-status"]')?.focus());
    return true;
  }
  const canAdd = !writeBlocked && siteComplete && siteDocuments.length < SITE_PAGE_LIMIT;
  function appendPage() {
    if (!projectRevision || !canAdd) return;
    const position = projectPages.size + 1;
    const heading = position === 2 ? 'Вторая страница события' : 'Страница события ' + position;
    void write(addPage(projectRevision, JSON.stringify({ ...eventPage, hero: { ...eventPage.hero, heading } })));
  }

  const projectPosition = projectRevision ? [...projects.keys()].indexOf(projectRevision.projectId) : -1;
  const projectLabel = managed?.projectName ?? (projectPosition < 0 ? 'Проект сайта' : 'Проект сайта ' + (projectPosition + 1));
  // Keep the confirmed shell visible while reading the snapshot after a page write.
  // Saving the shell still requires the exact current ProjectRevision.
  const savedSite = siteRead?.snapshot;
  const persistedShell = siteRead?.shell ?? null;
  const designedShell = savedSite ? shellDraft ?? persistedShell ?? defaultShell(savedSite.pages) : null;
  const chrome: SharedPageChrome | undefined = savedSite && designedShell ? {
    render: (part, select) => <SiteShellPart part={part} shell={designedShell} pages={savedSite.pages}
      home={savedSite.homeDocumentId} current={active.confirmed.documentId} onSelect={select}
      onNavigate={select ? undefined : id => { const doc = projectPages.get(id); if (doc) selectPage(doc, true); }} />,
    inspect: layer => <ShellInspector key={layer} layer={layer} draft={designedShell} saved={persistedShell}
      pages={savedSite.pages} locked={signingOut || reauth === 'checking'} confirmed={shellConfirmed} onConfirm={setShellConfirmed}
      onChange={next => { setShellDraft(next); setShellConfirmed(false); }}
      onReset={() => { setShellDraft(null); setShellConfirmed(false); }}
      onSave={() => {
        const parsed = parseSiteShell(designedShell);
        if (parsed && projectRevision && confirmedSite?.snapshot && siteComplete && !writeBlocked && shellConfirmed) {
          void write(saveShell(projectRevision, parsed));
        }
      }} saveBlocked={writeBlocked || !siteComplete || !confirmedSite?.snapshot} />,
  } : undefined;
  const controls = <>
    <nav aria-label="Страницы проекта" aria-describedby={pageGuide} className="live-page-nav">
      <span className="live-nav-label"><Glyph name="folder" />Страницы</span>
      <ul ref={pageStrip}>{[...projectPages.values()].map(doc => {
        const openedPage = opened.get(doc.documentId);
        const dirtyId = openedPage && isEdited(openedPage) ? pageGuide + doc.documentId : undefined;
        return <li key={doc.documentId}>
          <button className="z-button" type="button" aria-current={doc.documentId === activeId ? 'page' : undefined}
            title={doc.title} aria-describedby={dirtyId} disabled={locked} onClick={() => selectPage(doc)}><span>{doc.title}</span></button>
          {dirtyId && <small id={dirtyId}>Изменено</small>}
        </li>;
      })}</ul>
      <button className="z-button" type="button" disabled={!canAdd} onClick={appendPage}>
        <Glyph name="plus" />Добавить страницу
      </button>
      <button className="z-button" type="button" disabled={!projectRevision || writingReceipt || reauth === 'checking' || signingOut}
        onClick={() => changeSiteView('structure')}>Структура сайта</button>
      <details className="live-guide"><summary aria-label="О названиях страниц и черновиках">О страницах</summary><p id={pageGuide}>Названия страниц берутся из сохранённых заголовков Hero. {draftLifetime}</p></details>
    </nav>
    <div ref={studioSave} className="live-save" data-state={display}>
      {message}{authNotice}{reconciliation}{recoveryButton}{managed && recoveryFeedback}{documentListFeedback}{logout}
      <ExpiredReceiptDrafts drafts={receiptDrafts.filter(draft => draft.projectId === projectRevision?.projectId)} />
      {document.documentElement.dataset.fakeAi === 'enabled' && confirmed && projectRevision &&
        <AIHeading key={confirmed.documentId + projectRevision.id + confirmed.revisionId} token={token}
          pin={{ projectRevision, documentId: confirmed.documentId, documentRevisionId: confirmed.revisionId, sha256: confirmed.sha256 }}
          contract={confirmed.context.contract} before={active.savedTitle} title={active.savedTitle}
          disabled={writeBlocked || status === 'denied' || leaving !== null || managed?.visible===false || (libraryEnabled && workspaceOpen)}
          localConflict={localHeadingConflict} onSave={applyHeading} />}
      {retryHeading && (status === 'ai-capacity' || status === 'ai-auth-refused') && <button type="button" className="z-button" disabled={writeBlocked} onClick={() => {
        if (!applyHeading(retryHeading)) { setRetryHeading(null); setStatus('ai-stopped'); }
      }}>Повторить сохранение предложения</button>}
      {status === 'conflict' && <ConflictRecovery edits={edits} structure={siteDraft} shell={shellDraft} onBack={managed ? ()=>requestWorkspaceTransition() : back} />}
      {shellDraft && <p>Есть черновик общей оболочки.</p>}
      {confirmedSite?.kind === 'ready' && !savedSite && <p>Сохраните структуру сайта, чтобы редактировать общие Header и Footer.</p>}
      {confirmedSite?.kind === 'error' && <button type="button" className="z-button" onClick={() => setSiteRead(undefined)}>Повторить чтение структуры и оболочки</button>}
      <button type="button" className="z-button z-primary" disabled={!projectRevision || !confirmed || Boolean(active?.draft) || !changed || writeBlocked}
        onClick={() => {
          if (projectRevision && confirmed && active) void write(savePage(projectRevision, confirmed.documentId, active.accepted));
        }}>
        Сохранить
      </button>
      {active?.draft && <p>Откройте изменённый слой и примените или отмените его черновик.</p>}
      {reauthorization}
      {confirmed && <details className="live-confirmation"><summary>Подтверждённая ревизия</summary><dl>
        <dt>Document ID</dt><dd>{confirmed.documentId}</dd>
        <dt>DocumentRevision</dt><dd data-testid="pilot-revision">{confirmed.revisionId}</dd>
        <dt>SHA-256</dt><dd data-testid="pilot-digest">{confirmed.sha256}</dd>
        <dt><label htmlFor={referenceId}>Ссылка на ревизию</label></dt>
        <dd><textarea id={referenceId} readOnly value={JSON.stringify({ revision: confirmed.revision, documentId: confirmed.documentId })} /></dd>
      </dl></details>}
    </div>
  </>;

  // Keep each page session mounted while only the active Canvas is rendered.
  const promotingDocumentId = pending?.op === SAVE_COMPONENT_PAGE ? JSON.parse(pending.bytes).documentId : null;
  return <>
    {libraryEnabled && workspaceOpen && library}
    <div className="live-studio-host" hidden={libraryEnabled && workspaceOpen}>
    {projectRevision && activeId && managed?.visible!==false && <SiteStudio onSessionExpired={setExpiredToken} selection={previewSelection} onSelect={setPreviewSelection} key={projectRevision.projectId} view={siteView} projectId={projectRevision.projectId}
      documents={siteDocuments} complete={siteComplete} listUnavailable={listUnavailable} token={token} activeId={activeId}
      busy={writingReceipt || reauth === 'checking' || signingOut} editingLocked={locked}
      canAdd={canAdd} canSave={!writeBlocked} snapshot={confirmedSite?.snapshot ?? null} shell={shellDraft ?? persistedShell} shellDirty={shellDraft !== null}
      siteState={confirmedSite?.kind ?? 'loading'} draft={siteDraft}
      feedback={<>{message}{authNotice}{reconciliation}{recoveryButton}{managed && recoveryFeedback}{documentListFeedback}{reauthorization}{logout}
        {status === 'conflict' && <section className="live-conflict" aria-label="Восстановление после конфликта">
          <p>Проект был изменён в другой вкладке. Черновики остались здесь. Скопируйте их перед выходом, откройте актуальный проект и перенесите изменения.</p>
          {(siteDraft || shellDraft || hasDrafts) && <CopyProjectEdits edits={edits} structure={siteDraft} shell={shellDraft} />}
        </section>}</>}
      onAdd={appendPage} onSave={manifest => { if (siteComplete) void write(saveSite(projectRevision, manifest)); }}
      onRetry={() => setSiteRead(undefined)}
      onView={changeSiteView} onWorkspace={back} onDraftChange={setSiteDraft} onPreviewNavigate={cancelPageRead}
      onEdit={doc => { if (!locked) void selectPage(doc, false, true); }} />}
    {[...opened].map(([id, doc]) => <StudioEditor key={id} active={id === activeId && siteView === 'editor'}
      document={doc} projectLabel={projectLabel} onBack={back} controls={controls} shared={chrome} initialPreview={editorPreviewTarget === id} promoting={promotingDocumentId === id}
      onPreviewChange={cancelPageRead}
      onDraftChange={draft => { updateDocument(id, { draft }); setRecovered(false); }}
      onApply={(accepted, draft) => { updateDocument(id, { accepted, draft }); setRecovered(false); }} />)}
    </div>
    {leaveDialog}
  </>;
}

function StudioDocumentWorkspace({ children, actions }: { children: ReactNode; actions?: ReactNode }) {
  return <div className="z-main zs-live-workspace" data-view={actions ? 'documents' : 'access'}>
    <header className="z-header">
      <div><BrandMark /><strong>ЗАРЯ</strong><span className="zs-crumb">/</span><span>Web Studio</span></div>
      <ThemeSelect />
    </header>
    <div className="z-content">
      <main className="zs-home">
        <header className="live-heading">
          <div>
            <p className="zs-kicker"><Glyph name="window" />Синтетический режим</p>
            <h1 tabIndex={-1}>{actions ? 'Мои документы' : 'Вход в Web Studio'}</h1>
          </div>
          {actions}
        </header>
        {children}
      </main>
    </div>
  </div>;
}

function Surface() {
  const theme = useWorkspaceTheme();
  const [sessionKey, resetSession] = useState(0);
  return <div className="zarya zs-platform" data-zarya-mode={theme.mode} data-zarya-scheme={theme.scheme}>
    <Pilot key={sessionKey} onSignedOut={() => resetSession(key => key + 1)} />
  </div>;
}
createRoot(document.getElementById('root')!).render(<ThemeProvider><Surface /></ThemeProvider>);
