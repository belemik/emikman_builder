import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { WebPageEditor, useEventSession } from '../../src/web-page/WebPageEditor';
import { BrandMark, Glyph } from '../../src/studio/Controls';
import { ThemeProvider, ThemeSelect, useWorkspaceTheme } from '../../src/studio/Theme';
import type { WebPageDocumentSummary } from '../../src/projects/web-page-repository.dto';
import type { WebPageV01 } from '../../src/web-page/contract';
import event from '../../tests/fixtures/web-page/event.valid.json';
import '@fontsource/manrope/400.css';
import '@fontsource/manrope/600.css';
import '@fontsource/manrope/700.css';
import '../../src/workspace/workspace.css';
import '../../src/studio/studio.css';
import '../../src/web-page/web-page.css';
import './pilot.css';
import {
  claimSession, confirmSave, createProject, dispatch, listDocuments, openPage, parseLocator, readPage, sameContext, savePage,
  type BrowserSession, type Command, type Confirmed, type Locator,
} from './client';

type DocumentList = { kind: 'idle' | 'loading' | 'error' } |
  { kind: 'ready'; documents: readonly WebPageDocumentSummary[]; truncated: boolean };
type Status = 'opened' | 'idle' | 'dirty' | 'busy' | 'saved' | 'invalid' | 'conflict' | 'write-rejected'
  | 'unknown' | 'receipt-expired' | 'denied' | 'auth-required' | 'not-admitted';
type HeroEdits = Pick<ReturnType<typeof useEventSession>, 'heading' | 'body'>;
type ExpiredSaveDraft = { documentId: string; revisionId: string; current: HeroEdits; applied: HeroEdits };
const labels: Record<Status, string> = {
  opened: 'Открыта подтверждённая ревизия', idle: 'Синтетический режим', dirty: 'Изменено', busy: 'Выполняется запрос…',
  saved: 'Сохранено', invalid: 'Ошибка валидации', conflict: 'Конфликт ревизий',
  'write-rejected': 'Сохранение отклонено. Правки остались в редакторе.',
  unknown: 'Исход сохранения неизвестен. Проверьте исходный receipt.',
  'receipt-expired': 'Срок проверки receipt истёк. Исход операции не подтверждён. Актуальную версию можно открыть из «Моих документов».',
  denied: 'Не удалось открыть указанную ревизию.',
  'auth-required': 'Сессия недействительна. Введите новый код, затем повторите действие.',
  'not-admitted': 'Запрос не дошёл до хранилища. Повторите действие вручную.',
};

function AccessCodeForm({ label, action, disabled, className, onSubmit }: {
  label: string; action: string; disabled: boolean; className?: string; onSubmit: (code: string) => Promise<void>;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [code, setCode] = useState('');
  const [invalidFormat, setInvalidFormat] = useState(false);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    if (!/^zc_[0-9a-f]{32}$/.test(code)) {
      setInvalidFormat(true);
      input.current?.focus();
      return;
    }
    setCode('');
    void onSubmit(code);
  }

  return <form className={className} onSubmit={submit} noValidate>
    <label htmlFor={id}>{label}</label>
    <input ref={input} id={id} type="password" autoComplete="off" autoCapitalize="none" spellCheck={false}
      required value={code} aria-invalid={invalidFormat || undefined}
      aria-describedby={invalidFormat ? id + '-format' : undefined} onChange={event => {
        setCode(event.target.value);
        setInvalidFormat(false);
      }} />
    {invalidFormat && <p id={id + '-format'} role="alert">
      Неверный формат кода. Введите код целиком из файла доступа, без пробелов. Он начинается с zc_.
    </p>}
    <button className={className ? 'z-button z-primary' : 'z-button'} type="submit" disabled={disabled}>{action}</button>
  </form>;
}

function CopyConflictEdits({ value }: { value: string }) {
  const id = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const current = useRef(value);
  const [copyResult, setCopyResult] = useState<{ value: string; copied: boolean }>();
  useEffect(() => { current.current = value; }, [value]);
  const feedback = copyResult?.value === value ? copyResult.copied
    ? 'Скопировано в буфер обмена.'
    : 'Не удалось скопировать. Выделите текст и скопируйте его вручную.' : '';

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      if (current.current === value) setCopyResult({ value, copied: true });
    } catch {
      if (current.current !== value) return;
      setCopyResult({ value, copied: false });
      field.current?.focus();
      field.current?.select();
    }
  }

  return <div className="live-conflict-field">
    <label htmlFor={id}>Все правки Hero</label>
    <textarea id={id} ref={field} value={value} readOnly />
    <button type="button" className="z-button" onClick={() => void copy()}>Скопировать все правки</button>
    <p role="status">{feedback}</p>
  </div>;
}

function ConflictRecovery({ heading, body, onBack }: { heading: string; body: string; onBack: () => void }) {
  const edits = 'Заголовок Hero\n' + heading + '\n\nОсновной текст Hero\n' + body;
  return <section className="live-conflict" aria-label="Восстановление после конфликта">
    <p>Документ был изменён в другой вкладке. Ваши правки сохранены в текущей вкладке. Перед выходом скопируйте их, откройте актуальную версию документа и перенесите изменения.</p>
    <details>
      <summary>Как продолжить работу</summary>
      <ol>
        <li>Скопируйте заголовок и текст одним действием «Скопировать все правки».</li>
        <li>Откройте актуальную версию из «Моих документов».</li>
        <li>Вставьте копию в текстовый редактор и перенесите нужные значения в Inspector.</li>
        <li>Нажмите «Применить».</li>
        <li>Нажмите «Сохранить».</li>
        <li>Дождитесь статуса «Сохранено» и подтверждённой ревизии.</li>
      </ol>
      <CopyConflictEdits value={edits} />
      <button type="button" className="z-button" onClick={onBack}>Перейти в «Мои документы»</button>
    </details>
  </section>;
}

function ExpiredSaveDrafts({ drafts }: { drafts: readonly ExpiredSaveDraft[] }) {
  if (drafts.length === 0) return null;
  const fields = ({ heading, body }: HeroEdits) => 'Заголовок Hero\n' + heading + '\n\nОсновной текст Hero\n' + body;
  return <section className="live-conflict" aria-label="Правки после истечения receipt">
    <p>Копии правок хранятся в этой вкладке. Откройте нужную страницу и перенесите правки вручную.</p>
    {drafts.map(({ documentId, revisionId, current, applied }, index) =>
      <details key={index}>
        <summary>{current.heading || 'Правки Hero'} · {documentId}</summary>
        <p>Подтверждённая до отправки ревизия · {revisionId}</p>
        <CopyConflictEdits value={current.heading === applied.heading && current.body === applied.body ? fields(current)
          : 'Ввод в Inspector\n' + fields(current) + '\n\nПрименённые правки\n' + fields(applied)} />
      </details>)}
  </section>;
}

function StudioEditor({ initial, onBack, controls, onDraftChange, onApply }: {
  initial: WebPageV01; onBack: (edits: HeroEdits) => void; controls: (session: ReturnType<typeof useEventSession>) => ReactNode;
  onDraftChange: (dirty: boolean) => void; onApply: (page: WebPageV01) => void;
}) {
  const session = useEventSession(initial, { onDraftChange, onApply });
  return <WebPageEditor session={session} onBack={() => onBack(session)} storageControls={controls(session)} />;
}

function Pilot() {
  const [session, setSession] = useState<BrowserSession | null>(null);
  const token = session?.handle ?? '';
  const [loginState, setLoginState] = useState<'idle' | 'checking' | 'denied'>('idle');
  const [status, setStatus] = useState<Status>('idle');
  const [documentList, setDocumentList] = useState<DocumentList>({ kind: 'idle' });
  const [locatorText, setLocatorText] = useState('');
  const [confirmed, setConfirmed] = useState<Confirmed | null>(null);
  const [initial, setInitial] = useState<WebPageV01 | null>(null);
  const [accepted, setAccepted] = useState<WebPageV01 | null>(null);
  const [draft, setDraft] = useState(false);
  const [savedPayload, setSavedPayload] = useState<string>();
  const appliedPayload = accepted ? JSON.stringify(accepted) : undefined;
  const changed = appliedPayload !== savedPayload;
  const [pending, setPending] = useState<Command | null>(null);
  const [expiredDrafts, setExpiredDrafts] = useState<readonly ExpiredSaveDraft[]>([]);
  const [recovered, setRecovered] = useState(false);
  const [reauth, setReauth] = useState<'idle' | 'checking' | 'accepted' | 'denied'>('idle');
  const [needsReauth, setNeedsReauth] = useState(false);
  const writing = useRef(false);
  const listRequest = useRef(0);

  useEffect(() => {
    if (!draft && !changed && !pending && expiredDrafts.length === 0) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [draft, changed, pending, expiredDrafts]);

  async function authorize(code: string) {
    if (loginState === 'checking') return;
    setLoginState('checking');
    try {
      const candidate = await claimSession(code);
      setSession(candidate);
      setNeedsReauth(false);
      setLoginState('idle');
      void refreshDocuments(candidate.handle);
    } catch { setLoginState('denied'); }
  }

  async function replaceSession(code: string) {
    if (!session || status === 'busy' || reauth === 'checking') return;
    setReauth('checking');
    try {
      // For Workspace without an open document, use the account tag from the original claim.
      const candidate = await claimSession(code);
      if (candidate.accountTag !== session.accountTag) throw Error('C_WEB_REAUTH');
      if (confirmed) {
        // The new lease must read the exact open revision. Preserve CAS, drafts and any uncertain command.
        const response = await openPage(await dispatch(candidate.handle, readPage(confirmed)), confirmed);
        if (response.confirmed.revisionId !== confirmed.revisionId || response.confirmed.sha256 !== confirmed.sha256
          || !sameContext(response.confirmed.context, confirmed.context)) throw Error('C_WEB_REAUTH');
      }
      setSession(candidate);
      setNeedsReauth(false);
      setStatus(previous => previous === 'auth-required' ? confirmed ? 'opened' : 'idle' : previous);
      setReauth('accepted');
      if (!confirmed) void refreshDocuments(candidate.handle);
    } catch {
      setReauth('denied');
    }
  }

  async function write(command: Command, reconcile = false) {
    if (writing.current || needsReauth || reauth === 'checking') return;
    writing.current = true;
    setStatus('busy');
    setPending(command);
    setRecovered(false);
    try {
      const response = await dispatch(token, command, reconcile);
      if (response.kind === 'session-expired') {
        setNeedsReauth(true);
        if (response.notAdmitted) {
          setPending(null);
          setStatus('auth-required');
        } else {
          setStatus('unknown');
        }
        return;
      }
      if (response.kind === 'receipt-expired') {
        setPending(null);
        setStatus('receipt-expired');
        return;
      }
      if (response.kind === 'not-admitted') {
        setPending(null);
        setStatus('not-admitted');
        return;
      }
      if (response.kind === 'conflict') {
        setPending(null);
        setStatus(response.reason === 'EXPECTED_REVISION_MISMATCH' ? 'conflict' : 'write-rejected');
        return;
      }
      if (response.kind === 'invalid') { setPending(null); setStatus('invalid'); return; }
      const result = await confirmSave(response, command);
      if (confirmed && !sameContext(result.context, confirmed.context)) throw Error('C_WEB_CONTEXT_CHANGED');
      if (initial) {
        setConfirmed(result);
        setSavedPayload(JSON.parse(command.bytes).payload);
      } else {
        void refreshDocuments(token);
      }
      setPending(null);
      setStatus('saved');
      setRecovered(reconcile);
    } catch {
      setStatus('unknown');
    } finally {
      writing.current = false;
    }
  }

  async function refreshDocuments(currentToken: string) {
    const request = ++listRequest.current;
    setDocumentList({ kind: 'loading' });
    try {
      const result = await listDocuments(currentToken);
      if (request === listRequest.current) setDocumentList({ kind: 'ready', ...result });
    } catch (error) {
      if (request !== listRequest.current) return;
      setDocumentList({ kind: 'error' });
      if (error instanceof Error && error.message === 'C_WEB_SESSION') setNeedsReauth(true);
    }
  }

  async function reopen(locator: Locator, listing?: WebPageDocumentSummary) {
    setStatus('busy');
    try {
      const response = await dispatch(token, readPage(locator));
      if (response.kind === 'session-expired') {
        setNeedsReauth(true);
        setStatus('auth-required');
        return;
      }
      const result = await openPage(response, locator);
      if (listing && (result.confirmed.revisionId !== listing.revisionId || result.confirmed.sha256 !== listing.sha256)) {
        throw Error('C_WEB_LIST_REVISION');
      }
      setInitial(result.page); setAccepted(result.page); setSavedPayload(JSON.stringify(result.page));
      setConfirmed(result.confirmed); setStatus('opened');
      setRecovered(false);
    } catch { setStatus('denied'); }
  }

  function reopenReference(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const locator = parseLocator(locatorText);
    if (!locator) { setStatus('invalid'); return; }
    void reopen(locator);
  }

  function back(edits?: HeroEdits) {
    if (status === 'busy' || reauth === 'checking') return;
    if (pending && !window.confirm('Вернуться без результата проверки receipt? Исход операции останется неизвестен.')) return;
    if (draft || changed) {
      if (status === 'receipt-expired' && edits && accepted && confirmed) {
        const { documentId, revisionId } = confirmed;
        const current = { heading: edits.heading, body: edits.body };
        const applied = { heading: accepted.hero.heading, body: accepted.hero.body.text };
        setExpiredDrafts(previous => [...previous, { documentId, revisionId, current, applied }]);
      } else if (!window.confirm('Вернуться и удалить несохранённые правки?')) return;
    }
    if (confirmed) setLocatorText(JSON.stringify({ revision: confirmed.revision, documentId: confirmed.documentId }));
    setPending(null); setInitial(null); setAccepted(null); setConfirmed(null); setDraft(false); setSavedPayload(undefined);
    setRecovered(false); setReauth('idle'); setStatus('idle');
    if (!needsReauth) void refreshDocuments(token);
  }

  const edited = draft || changed;
  const display = edited && (status === 'saved' || status === 'opened') ? 'dirty' : status;
  const message = display === 'idle' ? null : <p role="status" data-testid="storage-status">
    {recovered ? (edited ? 'Изменено · предыдущая ревизия подтверждена по receipt' : 'Сохранено · результат восстановлен по receipt')
      : display === 'dirty' ? (draft ? 'Черновик' : 'Применено в сессии') : display === 'busy' && pending ? 'Сохранение…' : labels[display]}
  </p>;
  const reconciliation = pending && status === 'unknown'
    ? <button type="button" className="z-button" disabled={reauth === 'checking' || needsReauth} onClick={() => void write(pending, true)}>Проверить receipt</button> : null;
  const locked = status === 'busy' || Boolean(pending) || needsReauth || reauth === 'checking';
  const reauthorization = <details>
    <summary>Повторная авторизация</summary>
    <AccessCodeForm label="Новый одноразовый код доступа" action="Проверить новую сессию"
      disabled={status === 'busy' || reauth === 'checking'} onSubmit={replaceSession} />
    <p aria-live="polite">{reauth === 'checking' ? 'Проверка владельца…'
      : reauth === 'accepted' && !needsReauth ? confirmed ? 'Сессия обновлена для владельца этой ревизии.' : 'Сессия Workspace обновлена.'
      : reauth === 'denied' ? confirmed ? 'Сессию для этой ревизии подтвердить не удалось.' : 'Сессию для этого Workspace подтвердить не удалось.' : ''}</p>
  </details>;
  const authNotice = needsReauth && status !== 'auth-required' && <p role="status">
    Сессия недействительна. Введите новый код в разделе «Повторная авторизация».
  </p>;
  if (!token) return <StudioDocumentWorkspace>
    <AccessCodeForm label="Одноразовый код доступа" action="Открыть Workspace" className="live-access"
      disabled={loginState === 'checking'} onSubmit={authorize} />
    {loginState === 'denied' && <p role="alert">Код недействителен или истёк. Выпустите новый код локально.</p>}
  </StudioDocumentWorkspace>;
  if (!initial) return <StudioDocumentWorkspace actions={<div className="zs-row live-actions">
    <button className="z-button z-primary" type="button" disabled={locked || status === 'receipt-expired'}
      onClick={() => void write(createProject(JSON.stringify(event)))}><Glyph name="plus" />Создать страницу события</button>
    {message}{authNotice}{reconciliation}
  </div>}>
    {reauthorization}
    <ExpiredSaveDrafts drafts={expiredDrafts} />
    <section className="zs-work live-documents" aria-label="Мои документы" aria-busy={documentList.kind === 'loading'}>
      <header><h2>Мои документы</h2>
      <button className="z-button" type="button" disabled={documentList.kind === 'loading' || locked}
        onClick={() => void refreshDocuments(token)}>Обновить список</button></header>
      <div aria-live="polite">
        {documentList.kind === 'loading' && <p>Загружаем документы…</p>}
        {documentList.kind === 'error' && <p>Не удалось загрузить документы. Проверьте сессию и повторите чтение.</p>}
        {documentList.kind === 'ready' && (documentList.documents.length === 0
          ? <p>У вас пока нет документов.</p>
          : <ul className="live-document-cards">{documentList.documents.map(doc => <li key={doc.documentId}>
            <button className="z-button" type="button" disabled={locked} onClick={() => void reopen(doc, doc)}>
              <Glyph name="page" />{doc.title}
            </button>
          </li>)}</ul>)}
        {documentList.kind === 'ready' && documentList.truncated && <p>Показана часть документов. Доступ по сохранённой ссылке остаётся доступен.</p>}
      </div>
    </section>
    <details className="live-reference"><summary>Открыть историческую ревизию</summary><form onSubmit={reopenReference}>
      <label htmlFor="pilot-reopen">Ссылка на ревизию</label>
      <textarea id="pilot-reopen" maxLength={1024} value={locatorText} onChange={e => setLocatorText(e.target.value)} />
      <button type="submit" className="z-button" disabled={locked}>Открыть ревизию</button>
    </form></details>
  </StudioDocumentWorkspace>;

  return <StudioEditor initial={initial} onBack={back} {...{
    onDraftChange: setDraft,
    onApply: page => { setAccepted(page); setDraft(false); },
    controls: session => <div className="live-save">
      {message}{authNotice}{reconciliation}
      {status === 'conflict' && <ConflictRecovery heading={session.heading} body={session.body} onBack={back} />}
      {status === 'receipt-expired' && <button type="button" className="z-button" onClick={() => back(session)}>К моим документам</button>}
      {confirmed && <ExpiredSaveDrafts drafts={expiredDrafts.filter(item => item.documentId === confirmed.documentId)} />}
      <button type="button" className="z-button z-primary" disabled={!accepted || !confirmed || draft || !changed || locked
        || status === 'conflict' || status === 'write-rejected' || status === 'receipt-expired'}
        onClick={() => { if (confirmed && appliedPayload) void write(savePage(confirmed.revision, confirmed.documentId, appliedPayload)); }}>
        Сохранить
      </button>
      {draft && <p>Подтвердите локальную правку перед сохранением.</p>}
      {confirmed && reauthorization}
      {confirmed && <details className="live-confirmation"><summary>Подтверждённая ревизия</summary><dl>
        <dt>DocumentRevision</dt><dd data-testid="pilot-revision">{confirmed.revisionId}</dd>
        <dt>SHA-256</dt><dd data-testid="pilot-digest">{confirmed.sha256}</dd>
        <dt><label htmlFor="pilot-reference">Ссылка на ревизию</label></dt>
        <dd><textarea id="pilot-reference" readOnly value={JSON.stringify({ revision: confirmed.revision, documentId: confirmed.documentId })} /></dd>
      </dl></details>}
    </div>,
  }} />;
}

function StudioDocumentWorkspace({ children, actions }: { children: ReactNode; actions?: ReactNode }) {
  return <div className="z-main zs-live-workspace">
    <header className="z-header">
      <div><BrandMark /><strong>ЗАРЯ</strong><span className="zs-crumb">Workspace</span></div>
      <ThemeSelect />
    </header>
    <div className="z-content">
      <main className="zs-home">
        <div className="zs-chat-head">
          <div><p className="zs-kicker"><Glyph name="window" /> Синтетический режим</p><h1>Web Studio</h1></div>
          <div aria-hidden="true" className="zs-sun" />
        </div>
        {actions}
        {children}
      </main>
    </div>
  </div>;
}

function Surface() {
  const theme = useWorkspaceTheme();
  return <div className="zarya zs-platform" data-zarya-mode={theme.mode} data-zarya-scheme={theme.scheme}><Pilot /></div>;
}
createRoot(document.getElementById('root')!).render(<ThemeProvider><Surface /></ThemeProvider>);
