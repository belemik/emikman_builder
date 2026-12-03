import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Modal } from '../../src/workspace/Overlays';
import { Glyph } from '../../src/studio/Controls';
import {
  HEADING_BUDGET_PROFILE, HEADING_BUDGET_STATUS_PROFILE, HEADING_BUDGET_STATUS_ROUTE, isHeadingOperationId,
  HEADING_PROPOSAL_EXAMPLE, HEADING_PROPOSAL_FIELD, HEADING_PROPOSAL_PROFILE, HEADING_PROPOSAL_ROUTE,
  HEADING_PROMPT_LIMIT, type HeadingBudgetSnapshot, type HeadingProposal, type HeadingProposalPin,
} from '../../src/projects/heading-proposal.dto';
import { WEB_PAGE_WORKSPACE_HTTP_SCOPE } from '../../server/projects/c-test-web-page-policy';
import { approveHeading, type HeadingCommand } from './client';

const record = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const messages: Readonly<Record<string,string>> = Object.freeze({
  UNSUPPORTED_PROMPT: 'Этот режим понимает просьбу предложить новый заголовок. Воспользуйтесь примером запроса.',
  STALE_BASE: 'Ревизия изменилась. Откройте актуальную страницу и запросите предложение снова.',
  NO_CHANGE: 'Другой заголовок не найден.',
  INVALID_CANDIDATE: 'Предложение не прошло проверку. Оно не показано.',
  ACCESS: 'Доступ к странице не подтверждён. Проверьте сессию в редакторе.',
  AI_BUDGET_EXHAUSTED: 'Для нового предложения недостаточно тестового бюджета.',
  AI_NOT_ADMITTED: 'AI занят. Запрос не отправлен. Попробуйте позже.',
  UNAVAILABLE: 'Не удалось получить предложение. Повторите запрос вручную.',
});
const units = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function readBudget(value: unknown): HeadingBudgetSnapshot | null {
  const snapshot = record(value);
  const status = record(snapshot?.status);
  const quote = record(snapshot?.quote);
  if (!quote || !units(quote.reserveUnits) || !quote.reserveUnits || !units(quote.heldUnits)
    || quote.heldUnits > quote.reserveUnits || typeof quote.reserveAvailable !== 'boolean') return null;
  const estimate = { reserveUnits: quote.reserveUnits, heldUnits: quote.heldUnits, reserveAvailable: quote.reserveAvailable };
  if (status?.state === 'NONE' || status?.state === 'UNKNOWN' || status?.state === 'BLOCKED' || status?.state === 'NOT_ADMITTED') {
    if (status.state !== 'UNKNOWN' && estimate.heldUnits !== 0) return null;
    return { status: { state: status.state }, quote: estimate };
  }
  if (!status || !units(status.units) || estimate.heldUnits !== 0) return null;
  if (status.state === 'SETTLED' && status.units > 0) return { status: { state: status.state, units: status.units }, quote: estimate };
  if (status.state === 'RELEASED' && status.units === 0) return { status: { state: status.state, units: status.units }, quote: estimate };
  return null;
}

class HeadingRequestFailure extends Error {
  constructor(code: string, readonly budget: HeadingBudgetSnapshot | null) { super(code); }
}

async function requestHeading(token: string, pin: HeadingProposalPin, prompt: string, before: string,
  contract: HeadingProposal['contract'], signal: AbortSignal, operationId?: string) {
  const profile = operationId ? HEADING_BUDGET_PROFILE : HEADING_PROPOSAL_PROFILE;
  const response = await fetch(HEADING_PROPOSAL_ROUTE, {
    method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type':'application/json',
      'x-test-decoder-profile': profile },
    body: JSON.stringify({ profile, ...pin, prompt, ...(operationId ? { operationId } : {}) }),
  });
  if (response.status === 401 || response.status === 403) throw Error('ACCESS');
  const envelope = record(await response.json());
  if (envelope?.scope !== WEB_PAGE_WORKSPACE_HTTP_SCOPE) throw Error('UNAVAILABLE');
  const result = record(envelope.result);
  const budget = readBudget(envelope.budget);
  if (!response.ok) {
    throw new HeadingRequestFailure(result?.kind === 'rejected' && typeof result.code === 'string' ? result.code : 'UNAVAILABLE', budget);
  }
  if (operationId && budget?.status.state !== 'SETTLED' && budget?.status.state !== 'RELEASED') throw Error('AI_STATUS_REQUIRED');
  const diff = record(result?.scopeDiff);
  if (result?.kind !== 'proposal' || result.validation !== 'passed' || result.contract !== contract
    || JSON.stringify(result.pin) !== JSON.stringify(pin) || diff?.path !== HEADING_PROPOSAL_FIELD || diff.before !== before
    || typeof diff.after !== 'string' || !diff.after.trim() || diff.after.length > 100 || diff.after === before
    || Object.keys(diff).length !== 3) throw Error('INVALID_CANDIDATE');
  const proposal: HeadingProposal = { kind: 'proposal', validation: 'passed', pin, contract,
    scopeDiff: { path: HEADING_PROPOSAL_FIELD, before, after: diff.after } };
  const command = result.ticket === undefined ? null :
    typeof result.ticket === 'string' ? approveHeading(result.ticket, proposal) : undefined;
  if (command === undefined) throw Error('INVALID_CANDIDATE');
  return { diff: proposal.scopeDiff, command, budget };
}

async function readBudgetStatus(token: string, projectId: string, signal: AbortSignal, operationId?: string, confirmUnregistered = false) {
  const profile = HEADING_BUDGET_STATUS_PROFILE;
  const response = await fetch(HEADING_BUDGET_STATUS_ROUTE, {
    method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'x-test-decoder-profile': profile },
    body: JSON.stringify({ profile, projectId, ...(operationId ? { operationId, ...(confirmUnregistered ? { confirmUnregistered: true } : {}) } : {}) }),
  });
  if (response.status === 401 || response.status === 403) throw Error('ACCESS');
  if (!response.ok) throw Error('AI_STATUS_REQUIRED');
  const envelope = record(await response.json());
  const budget = readBudget(envelope?.budget);
  if (envelope?.scope !== WEB_PAGE_WORKSPACE_HTTP_SCOPE || !budget) throw Error('AI_STATUS_REQUIRED');
  return budget;
}

function uncertainBudget(heldUnits = 0) {
  const hold = heldUnits ? `Удерживается резерв: ${heldUnits} тест. ед.` : 'Оформленный резерв удерживается до сверки.';
  return `Исход запроса уточняется. ${hold} Проверьте статус. Редактор доступен.`;
}

type BudgetPhase = 'check' | 'ready' | 'complete';

export function AIHeading({ token, pin, before, contract, title, disabled, localConflict, onSave }: {
  token: string; pin: HeadingProposalPin; before: string; contract: HeadingProposal['contract']; title: string; disabled: boolean;
  localConflict: boolean; onSave: (command: HeadingCommand) => boolean;
}) {
  const id = useId();
  const budget = document.documentElement.dataset.aiBudget === 'enabled';
  const projectId = pin.projectRevision.projectId;
  const storageKey = 'zarya-pilot-ai-attempt:' + projectId;
  const operation = useRef<string | undefined>(undefined);
  const [phase, setPhase] = useState<BudgetPhase>('check');
  const [quote, setQuote] = useState<HeadingBudgetSnapshot['quote'] | null>(null);
  const [checking, setChecking] = useState(false);
  const [budgetMessage, setBudgetMessage] = useState('');
  function remember(value?: string) {
    operation.current = value;
    try {
      if (value) sessionStorage.setItem(storageKey, value);
      else sessionStorage.removeItem(storageKey);
    } catch { /* The server can find the active attempt for the authorized project. */ }
  }
  function remembered() {
    if (operation.current) return operation.current;
    try {
      const value = sessionStorage.getItem(storageKey);
      if (isHeadingOperationId(value)) return value;
    } catch { /* Storage is optional for this lookup. */ }
  }
  const trigger = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const statusButton = useRef<HTMLButtonElement>(null);
  const inFlight = useRef<AbortController | null>(null);
  const [open, setOpen] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [proposal, setProposal] = useState<Awaited<ReturnType<typeof requestHeading>> | null>(null);
  const [reviewed, setReviewed] = useState(false);
  const [decision, setDecision] = useState('');
  const saveButton = useRef<HTMLButtonElement>(null);
  const diff = proposal?.diff;
  const availability = busy || phase === 'check' ? 'Доступность уточняется.'
    : quote?.reserveAvailable ? 'Резерв доступен.' : 'Резерв сейчас недоступен.';
  function close() {
    inFlight.current?.abort();
    inFlight.current = null;
    setChecking(false); setBudgetMessage(''); setPhase('check'); setQuote(null);
    setOpen(false); setPrompt(''); setBusy(false); setError(''); setProposal(null); setReviewed(false); setDecision('');
  }
  useEffect(() => {
    if (disabled) close();
  }, [disabled]);
  useEffect(() => {
    if (budget) close();
    return () => { inFlight.current?.abort(); };
  }, [token, budget]);
  useEffect(() => {
    if (open) {
      const frame = requestAnimationFrame(() => input.current?.focus());
      return () => cancelAnimationFrame(frame);
    }
  }, [open]);
  function showTerminal(snapshot: HeadingBudgetSnapshot, hasProposal: boolean) {
    const { status } = snapshot;
    if (status.state !== 'SETTLED' && status.state !== 'RELEASED' && status.state !== 'NOT_ADMITTED') return false;
    setQuote(snapshot.quote);
    setPhase('complete');
    const pageStatus = hasProposal ? ' Проверено одно изменённое поле. Версия страницы прежняя.' : '';
    if (status.state === 'SETTLED') {
      const unavailable = hasProposal ? '' : 'Расход подтверждён. Текст предложения недоступен. ';
      setBudgetMessage(`${unavailable}Списано: ${status.units} тест. ед.${pageStatus}`);
    } else if (status.state === 'RELEASED') {
      setBudgetMessage(`Подтверждено отсутствие расхода. Резерв освобождён.${pageStatus}`);
    } else {
      setBudgetMessage('Запрос не был зарегистрирован и не отправлен. Можно подготовить новый запрос.');
    }
    return true;
  }
  function prepareNewIntent() {
    if (phase !== 'complete' || inFlight.current) return;
    remember();
    setProposal(null); setReviewed(false); setDecision(''); setError(''); setBudgetMessage('');
    setPhase('ready');
    input.current?.focus();
  }
  async function checkStatus(confirmUnregistered = false) {
    if (disabled || inFlight.current) return;
    const controller = new AbortController();
    inFlight.current = controller;
    setChecking(true); setPhase('check'); setError('');
    try {
      const pendingId = remembered();
      const snapshot = await readBudgetStatus(token, projectId, controller.signal, pendingId, confirmUnregistered);
      if (inFlight.current !== controller || controller.signal.aborted) return;
      setQuote(snapshot.quote);
      const { state } = snapshot.status;
      if (state === 'UNKNOWN' || state === 'NONE' && pendingId) {
        setBudgetMessage(uncertainBudget(snapshot.quote.heldUnits));
      } else if (state === 'BLOCKED') {
        setBudgetMessage('Новый запрос приостановлен. Обратитесь к владельцу стенда.');
      } else {
        if (document.activeElement === statusButton.current) input.current?.focus();
        if (!showTerminal(snapshot, false)) {
          setPhase('ready');
          setBudgetMessage('');
        }
      }
    } catch (failure) {
      if (inFlight.current === controller && !controller.signal.aborted) {
        setBudgetMessage(failure instanceof Error && failure.message === 'ACCESS'
          ? messages.ACCESS : 'Статус сейчас недоступен. Проверьте его позже.');
      }
    } finally {
      if (inFlight.current === controller) { inFlight.current = null; setChecking(false); }
    }
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (disabled || inFlight.current || !prompt.trim() || budget && (phase !== 'ready' || operation.current)) return;
    const operationId = budget ? crypto.randomUUID() : undefined;
    if (budget) { remember(operationId); setBudgetMessage(''); }
    const controller = new AbortController();
    inFlight.current = controller;
    setBusy(true); setError(''); setProposal(null); setReviewed(false); setDecision('');
    try {
      const proposed = await requestHeading(token, pin, prompt, before, contract, controller.signal, operationId);
      if (inFlight.current === controller) {
        if (budget && proposed.budget) showTerminal(proposed.budget, true);
        setProposal(proposed);
      }
    } catch (failure) {
      if (inFlight.current === controller && !controller.signal.aborted) {
        const code = failure instanceof Error ? failure.message : '';
        const snapshot = failure instanceof HeadingRequestFailure ? failure.budget : null;
        if (snapshot) setQuote(snapshot.quote);
        const notAdmitted = code === 'AI_BUDGET_EXHAUSTED' || code === 'AI_NOT_ADMITTED' || code === 'UNSUPPORTED_PROMPT';
        if (budget && snapshot && showTerminal(snapshot, false)) {
          return;
        }
        if (budget && !notAdmitted) {
          setBudgetMessage(code === 'ACCESS' ? messages.ACCESS : uncertainBudget(snapshot?.quote.heldUnits));
          setPhase('check');
        } else {
          if (budget) remember();
          setError(Object.hasOwn(messages,code) ? messages[code] : messages.UNAVAILABLE);
        }
      }
    } finally {
      if (inFlight.current === controller) { inFlight.current = null; setBusy(false); }
    }
  }
  function changePrompt(value: string) {
    setPrompt(value); setError(''); setProposal(null); setReviewed(false); setDecision('');
  }
  return <>
    <button ref={trigger} type="button" className="z-button" disabled={disabled} aria-haspopup="dialog" onClick={() => { setOpen(true); if (budget) void checkStatus(); }}>
      <Glyph name="spark" /> AI Chat
    </button>
    <Modal title="AI Chat" open={open && !disabled} onClose={close} dismissLabel="Закрыть" returnFocusRef={trigger}>
      <section className="z-modal-body live-ai">
        <div className="live-ai-context">
          <strong>Страница «{title}»</strong>
          <p>Тестовый режим. Предложение касается заголовка сохранённой страницы. Черновик остаётся в редакторе.</p>
        </div>
        {budget && quote && <p id={id + '-budget'}>
          Необходимый резерв: {quote.reserveUnits} тест. ед. {availability}
        </p>}
        <form onSubmit={submit} className="live-ai-form">
          <label htmlFor={id}>Запрос</label>
          <textarea ref={input} id={id} rows={2} value={prompt} maxLength={HEADING_PROMPT_LIMIT} required readOnly={busy || budget && phase === 'complete'}
            aria-describedby={id + '-example' + (budget && quote ? ' ' + id + '-budget' : '')} onChange={event => changePrompt(event.target.value)} />
          <p id={id + '-example'}>Пример: «{HEADING_PROPOSAL_EXAMPLE}».</p>
          <div className="zs-row">
            <button type="button" className="z-button" disabled={busy || budget && phase === 'complete'} onClick={() => { changePrompt(HEADING_PROPOSAL_EXAMPLE); input.current?.focus(); }}>Использовать пример</button>
            <button type="submit" className="z-button z-primary" disabled={!prompt.trim()} aria-disabled={busy || budget && phase !== 'ready' || undefined}>Получить предложение</button>
          </div>
        </form>
        {budget && phase === 'complete' && <button type="button" className="z-button"
          onClick={prepareNewIntent}>Подготовить новый запрос</button>}
        {budget && phase === 'check' && <button ref={statusButton} type="button" className="z-button" aria-disabled={checking || undefined}
          onClick={() => void checkStatus(true)}>Проверить статус</button>}
        {error && <p role="alert" className="live-ai-error">{error}</p>}
        <p role="status" className="live-ai-status">{busy
          ? budget && quote ? `Проверяем бюджет и резервируем до ${quote.reserveUnits} тест. ед. для запроса…` : 'Готовим предложение…'
          : checking ? 'Проверяем статус…'
          : budget ? [decision, budgetMessage].filter(Boolean).join(' ')
          : decision || (diff ? 'Валидация пройдена. Проверено одно изменённое поле.' : '')}</p>
        {proposal && diff && <section className="live-ai-result" aria-label="Предложение">
          <p>Замена заголовка Hero <code>{diff.path}</code></p>
          <dl className="live-ai-diff">
            <div><dt>До</dt><dd>{diff.before}</dd></div>
            <div><dt>После</dt><dd>{diff.after}</dd></div>
          </dl>
          {proposal.command ? <>
            {localConflict && <p role="alert" className="live-ai-error">В заголовке есть ручная правка. Согласуйте её в редакторе и запросите новое предложение.</p>}
            <div className="zs-row">
              <button type="button" className="z-button" onClick={() => {
                setProposal(null); setReviewed(false); setDecision('Предложение отклонено. Проект не изменился.');
                input.current?.focus();
              }}>Отклонить предложение</button>
              {reviewed ? <button ref={saveButton} type="button" className="z-button z-primary" disabled={localConflict} onClick={() => {
                if (!proposal.command || !onSave(proposal.command)) {
                  setError('Применение остановлено. Проверьте текущую правку и запросите новое предложение.');
                  return;
                }
                close();
              }}>Применить и сохранить</button> :
                <button type="button" className="z-button z-primary" disabled={localConflict} onClick={() => {
                  setReviewed(true);
                  requestAnimationFrame(() => saveButton.current?.focus());
                }}>Принять предложение</button>}
            </div>
            {reviewed && <p>Подтвердите сохранение только заголовка Hero этой страницы. Остальные правки останутся черновиками.</p>}
          </> : <p>Предложение только для просмотра. Ревизия проверена при выдаче.</p>}
        </section>}
      </section>
    </Modal>
  </>;
}
