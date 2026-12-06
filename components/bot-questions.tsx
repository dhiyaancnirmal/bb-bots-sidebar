// The Questions panel: every decision a bot is waiting on (bot_raise "decide"), answered in one go.
// It sits under Child threads in the thread context card, in the Info tab, and as a context-row pill on
// narrow panes. It renders nothing outside a bot conversation or when nothing is waiting.
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { experimental_InfoSection as InfoSection, useRealtime, useRealtimeConnectionState, useRpc } from "@get-bb/plugin-sdk/app";
import type { ExperimentalThreadContextSegmentInput, ExperimentalThreadContextSegmentProps } from "@get-bb/plugin-sdk/app";
import type { OpenDecision, rpcContract } from "../contract";
import { recommendedOption } from "../lib/raises";
import "../bot-questions.css";

const BOTS_CHANGED = "project-bots-changed";
/** Context longer than this, or on several lines, starts folded so 3–5 questions stay scannable. */
const CONTEXT_FOLD_CHARS = 140;

/** The open decisions of the bot whose conversation `threadId` is, kept live. Per thread, per mount. */
export function useBotQuestions(threadId: string) {
  const rpc = useRpc<typeof rpcContract>();
  const [decisions, setDecisions] = useState<OpenDecision[] | null>(null);
  const sequence = useRef(0);
  const refresh = useCallback(() => {
    const current = ++sequence.current;
    return rpc.call("bot_decisions_list", { threadId }).then(
      (result) => { if (current === sequence.current) setDecisions(result.decisions); },
      () => { /* Keep the last known list; the next change event or reconnect retries. */ },
    );
  }, [rpc, threadId]);
  useEffect(() => { setDecisions(null); void refresh(); return () => { sequence.current++; }; }, [refresh]);
  useRealtime(BOTS_CHANGED, () => { void refresh(); });
  const connection = useRealtimeConnectionState();
  const previous = useRef(connection);
  useEffect(() => {
    if (connection === "connected" && previous.current !== "connected") void refresh();
    previous.current = connection;
  }, [connection, refresh]);
  /** Drop answered decisions at once, before the change event's refresh lands. */
  const drop = useCallback((ids: readonly string[]) => setDecisions((current) => current?.filter((row) => !ids.includes(row.id)) ?? current), []);
  return { decisions: decisions ?? [], loaded: decisions !== null, refresh, drop };
}

type Draft = { option: string | null; note: string };
const EMPTY: Draft = { option: null, note: "" };
const isAnswered = (draft: Draft | undefined) => draft !== undefined && ((draft.option ?? "") !== "" || draft.note.trim() !== "");
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/**
 * The questions and the send bar. Drafts are keyed by decision id and held by the always-mounted parent,
 * so they survive every refresh and BB folding the section: a decision that drops out and comes back
 * keeps what he picked, and only a successful send clears a draft.
 */
type Drafts = Partial<Record<string, Draft>>;
type FormProps = { threadId: string; drafts: Drafts; setDrafts: (update: (current: Drafts) => Drafts) => void } & Pick<ReturnType<typeof useBotQuestions>, "decisions" | "drop" | "refresh">;
function QuestionsForm({ threadId, decisions, drop, refresh, drafts, setDrafts }: FormProps) {
  const rpc = useRpc<typeof rpcContract>();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = decisions.filter((decision) => isAnswered(drafts[decision.id]));
  const update = (id: string, patch: Partial<Draft>) => {
    setError(null);
    setDrafts((current) => ({ ...current, [id]: { ...current[id] ?? EMPTY, ...patch } }));
  };
  const send = async () => {
    if (sending || ready.length === 0) return;
    const answers = ready.flatMap((decision) => {
      const draft = drafts[decision.id];
      return draft ? [{ decisionId: decision.id, selectedOption: draft.option, customText: draft.note.trim() === "" ? null : draft.note.trim() }] : [];
    });
    setSending(true); setError(null);
    try {
      await rpc.call("bot_decisions_answer", { threadId, answers });
      const sent = answers.map((answer) => answer.decisionId);
      setDrafts((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !sent.includes(id))));
      drop(sent);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      void refresh();
    } finally {
      setSending(false);
    }
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void send(); }
  };
  return (
    <div className="bq-root" onKeyDown={onKeyDown}>
      <ol className="bq-list">
        {decisions.map((decision) => (
          <QuestionCard key={decision.id} decision={decision} draft={drafts[decision.id] ?? EMPTY} disabled={sending}
            onPick={(option) => update(decision.id, { option })} onNote={(note) => update(decision.id, { note })} />
        ))}
      </ol>
      <div className="bq-footer">
        {(error ?? "") !== "" ? <p className="bq-error" role="alert">Couldn’t send. Your answers are still here. <span className="bq-error-detail">{error}</span></p> : null}
        <div className="bq-footer-row">
          <span className="bq-progress" aria-live="polite">{ready.length} of {decisions.length} answered</span>
          <button type="button" className="bq-send" disabled={ready.length === 0 || sending} onClick={() => { void send(); }}
            title={ready.length > 0 ? "Send (⌘↵)" : "Pick an option or write an answer first"}>
            {sending ? "Sending…" : (error ?? "") !== "" ? "Retry" : ready.length > 0 ? `Send ${plural(ready.length, "answer")}` : "Send"}
          </button>
        </div>
      </div>
    </div>
  );
}

function QuestionCard({ decision, draft, disabled, onPick, onNote }: { decision: OpenDecision; draft: Draft; disabled: boolean; onPick: (option: string | null) => void; onNote: (note: string) => void }) {
  const name = useId();
  const recommended = recommendedOption(decision.options, decision.recommendation);
  const subject = decision.taskKey ?? decision.lane;
  const answered = isAnswered(draft);
  return (
    <li className="bq-card" data-answered={answered || undefined}>
      {subject !== null ? <span className="bq-chip" data-kind={decision.taskKey === null ? "lane" : "task"}>{subject}</span> : null}
      <p className="bq-question" id={`${name}-q`}>{decision.question}</p>
      {decision.context !== null ? <Context text={decision.context} /> : null}
      <div className="bq-options" role="radiogroup" aria-labelledby={`${name}-q`}>
        {decision.options.map((option, index) => (
          <label key={option} className="bq-option" data-checked={draft.option === option || undefined}>
            <input type="radio" name={name} value={option} checked={draft.option === option} disabled={disabled}
              onChange={() => onPick(option)}
              // A second click on the picked option clears it, so "just a note" is always reachable.
              onClick={() => { if (draft.option === option) onPick(null); }} />
            <span className="bq-option-text">{option}</span>
            {index === recommended ? <span className="bq-recommended">Recommended</span> : null}
          </label>
        ))}
      </div>
      {decision.recommendation !== null && recommended < 0 ? <p className="bq-note-hint">Recommends: {decision.recommendation}</p> : null}
      <textarea className="bq-note" rows={1} value={draft.note} disabled={disabled} maxLength={2000}
        placeholder={draft.option !== null ? "Add a note…" : "Or write your own answer…"} aria-label={`Note or your own answer: ${decision.question}`}
        onChange={(event) => onNote(event.target.value)} />
    </li>
  );
}

function Context({ text }: { text: string }) {
  const long = text.length > CONTEXT_FOLD_CHARS || text.includes("\n");
  const [open, setOpen] = useState(!long);
  if (!long) return <p className="bq-context">{text}</p>;
  return (
    <div className="bq-context-fold">
      <button type="button" className="bq-context-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        <svg aria-hidden="true" width="10" height="10" viewBox="0 0 12 12"><path d="M4.5 2.5 8 6l-3.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
        Context
      </button>
      {open ? <p className="bq-context">{text}</p> : null}
    </div>
  );
}

function Section({ threadId }: { threadId: string }) {
  const questions = useBotQuestions(threadId);
  const [drafts, setDrafts] = useState<Drafts>({});
  if (questions.decisions.length === 0) return null;
  return (
    <InfoSection label="Questions" count={questions.decisions.length}>
      <QuestionsForm threadId={threadId} drafts={drafts} setDrafts={setDrafts} {...questions} />
    </InfoSection>
  );
}

/** Thread context card (under Child threads) and Info tab. */
export function BotQuestionsSection({ threadId }: { threadId: string }) {
  return <Section key={threadId} threadId={threadId} />;
}

/** Context row on narrow panes: shown only while questions are waiting. */
export function useBotQuestionsVisible({ threadId }: ExperimentalThreadContextSegmentInput) {
  return useBotQuestions(threadId).decisions.length > 0;
}

export function BotQuestionsBannerSummary(props: ExperimentalThreadContextSegmentProps) {
  const { decisions } = useBotQuestions(props.threadId);
  if (decisions.length === 0) return null;
  return (
    <button type="button" ref={props.toggleRef} className="bq-pill" aria-expanded={props.isExpanded} onClick={() => { props.onToggle(); }}>
      <span className="bq-pill-dot" aria-hidden="true" />
      {plural(decisions.length, "question")}
    </button>
  );
}

export function BotQuestionsBannerDetails(props: ExperimentalThreadContextSegmentProps) {
  return <BannerDetails key={props.threadId} {...props} />;
}

function BannerDetails({ threadId, isExpanded }: ExperimentalThreadContextSegmentProps) {
  const questions = useBotQuestions(threadId);
  const [drafts, setDrafts] = useState<Drafts>({});
  if (!isExpanded || questions.decisions.length === 0) return null;
  return <div className="bq-banner-details"><QuestionsForm threadId={threadId} drafts={drafts} setDrafts={setDrafts} {...questions} /></div>;
}
