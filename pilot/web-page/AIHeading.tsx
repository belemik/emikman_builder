import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Modal } from '../../src/workspace/Overlays';
import { Glyph } from '../../src/studio/Controls';
import {
  HEADING_PROPOSAL_EXAMPLE, HEADING_PROPOSAL_FIELD, HEADING_PROPOSAL_PROFILE, HEADING_PROPOSAL_ROUTE,
  HEADING_PROMPT_LIMIT, type HeadingProposal, type HeadingProposalPin,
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
  UNAVAILABLE: 'Не удалось получить предложение. Повторите запрос вручную.',
});
async function requestHeading(token: string, pin: HeadingProposalPin, prompt: string, before: string,
  contract: HeadingProposal['contract'], signal: AbortSignal) {
  const response = await fetch(HEADING_PROPOSAL_ROUTE, {
    method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type':'application/json',
      'x-test-decoder-profile': HEADING_PROPOSAL_PROFILE },
    body: JSON.stringify({ profile: HEADING_PROPOSAL_PROFILE, ...pin, prompt }),
  });
  if (response.status === 401 || response.status === 403) throw Error('ACCESS');
  const envelope = record(await response.json());
  if (envelope?.scope !== WEB_PAGE_WORKSPACE_HTTP_SCOPE) throw Error('UNAVAILABLE');
  const result = record(envelope.result);
  if (!response.ok) throw Error(result?.kind === 'rejected' && typeof result.code === 'string' ? result.code : 'UNAVAILABLE');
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
  return { diff: proposal.scopeDiff, command };
}

export function AIHeading({ token, pin, before, contract, title, disabled, localConflict, onSave }: {
  token: string; pin: HeadingProposalPin; before: string; contract: HeadingProposal['contract']; title: string; disabled: boolean;
  localConflict: boolean; onSave: (command: HeadingCommand) => boolean;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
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
  function close() {
    inFlight.current?.abort();
    inFlight.current = null;
    setOpen(false); setPrompt(''); setBusy(false); setError(''); setProposal(null); setReviewed(false); setDecision('');
  }
  useEffect(() => {
    if (disabled) close();
  }, [disabled]);
  useEffect(() => () => { inFlight.current?.abort(); }, [token]);
  useEffect(() => {
    if (open) {
      const frame = requestAnimationFrame(() => input.current?.focus());
      return () => cancelAnimationFrame(frame);
    }
  }, [open]);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (disabled || inFlight.current || !prompt.trim()) return;
    const controller = new AbortController();
    inFlight.current = controller;
    setBusy(true); setError(''); setProposal(null); setReviewed(false); setDecision('');
    try {
      const proposed = await requestHeading(token, pin, prompt, before, contract, controller.signal);
      if (inFlight.current === controller) setProposal(proposed);
    } catch (failure) {
      if (inFlight.current === controller && !controller.signal.aborted) {
        const code = failure instanceof Error ? failure.message : '';
        setError(Object.hasOwn(messages,code) ? messages[code] : messages.UNAVAILABLE);
      }
    } finally {
      if (inFlight.current === controller) { inFlight.current = null; setBusy(false); }
    }
  }
  function changePrompt(value: string) {
    setPrompt(value); setError(''); setProposal(null); setReviewed(false); setDecision('');
  }
  return <>
    <button ref={trigger} type="button" className="z-button" disabled={disabled} aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <Glyph name="spark" /> AI Chat
    </button>
    <Modal title="AI Chat" open={open && !disabled} onClose={close} dismissLabel="Закрыть" returnFocusRef={trigger}>
      <section className="z-modal-body live-ai">
        <div className="live-ai-context">
          <strong>Страница «{title}»</strong>
          <p>Тестовый режим. Предложение касается заголовка сохранённой страницы. Черновик остаётся в редакторе.</p>
        </div>
        <form onSubmit={submit} className="live-ai-form">
          <label htmlFor={id}>Запрос</label>
          <textarea ref={input} id={id} rows={2} value={prompt} maxLength={HEADING_PROMPT_LIMIT} required readOnly={busy}
            aria-describedby={id + '-example'} onChange={event => changePrompt(event.target.value)} />
          <p id={id + '-example'}>Пример: «{HEADING_PROPOSAL_EXAMPLE}».</p>
          <div className="zs-row">
            <button type="button" className="z-button" disabled={busy} onClick={() => { changePrompt(HEADING_PROPOSAL_EXAMPLE); input.current?.focus(); }}>Использовать пример</button>
            <button type="submit" className="z-button z-primary" disabled={!prompt.trim()} aria-disabled={busy || undefined}>Получить предложение</button>
          </div>
        </form>
        {error && <p role="alert" className="live-ai-error">{error}</p>}
        <p role="status" className="live-ai-status">{busy ? 'Готовим предложение…' : decision || (diff ? 'Валидация пройдена. Проверено одно изменённое поле.' : '')}</p>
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
