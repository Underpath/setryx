import { type CSSProperties, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link, Navigate, useNavigate, useParams, useSearchParams } from 'react-router';
import {
  type FlatStep,
  type PlayerState,
  type PublicUser,
  type SnapshotExercise,
  correctableLog,
  createPlayer,
  withLeadIn,
  currentStep,
  elapsedMs,
  equipmentChecklist,
  estimateWorkoutSeconds,
  isTimed,
  loggedSets,
  nextBlockPreview,
  routineContextFor,
  remainingMs,
  stepDurationMs,
  stepsOf,
} from '@setryx/shared';
import { useMe } from '../session.ts';
import { ExercisePhotos } from '../components/exercises.tsx';
import { formatMinutes, useRoutines, useWorkout } from '../data.ts';
import { pendingRuns, useOutbox } from '../sync/outbox.ts';
import { FormError, Icon, Sheet, useToast } from '../components/ui.tsx';
import { Markdown } from '../components/Markdown.tsx';
import { useAllowNextNavigation } from '../components/backGuard.tsx';
import { duration, timer, uid, useMediaQuery } from '../util.ts';
import { addFinished, announce, clearActive, discardActive, loadActive } from './storage.ts';
import { usePlayer } from './usePlayer.ts';
import { useWakeLock } from './wakeLock.ts';

// ── Routes ──
// /play resumes the session saved on this device. It's a separate component
// from /play/:workoutId on purpose: when a started workout moves to /play,
// React must mount fresh and read the saved session, not reuse stale state.

export function ResumeRoute() {
  const me = useMe();
  const user = me.data!;
  const [active] = useState<PlayerState | null>(() => loadActive(user.id));
  return active ? <Player key={active.id} user={user} initial={active} /> : <Navigate to="/" replace />;
}

/** /play/:workoutId starts a workout, or offers to resume the one in progress. */
export function PlayerRoute() {
  const { workoutId } = useParams();
  const me = useMe();
  const user = me.data!;
  const [active, setActive] = useState<PlayerState | null>(() => loadActive(user.id));
  const [choice, setChoice] = useState<'resume' | 'new' | null>(null);

  if (!workoutId) return <Navigate to="/play" replace />;
  if (active && choice === null) {
    return (
      <div className="player-gate">
        <Sheet title="You have a workout in progress" onClose={() => setChoice('resume')}>
          <p className="muted">
            {active.workoutName} is still open. Resume it, or discard it and start {active.workoutId === workoutId ? 'it again from the beginning' : 'this one'}.
          </p>
          <button className="btn btn-primary btn-block" type="button" onClick={() => setChoice('resume')}>Resume {active.workoutName}</button>
          <button
            className="btn btn-quiet btn-block"
            type="button"
            onClick={() => {
              discardActive(user.id);
              setActive(null);
              setChoice('new');
            }}
          >
            Discard it and start over
          </button>
        </Sheet>
      </div>
    );
  }
  if (active && choice === 'resume') return <Player key={active.id} user={user} initial={active} />;
  return <NewSession user={user} workoutId={workoutId} />;
}

function NewSession({ user, workoutId }: { user: PublicUser; workoutId: string }) {
  const w = useWorkout(workoutId);
  const [params] = useSearchParams();
  const routines = useRoutines();
  const outbox = useOutbox(user.id);
  // Started from a routine's Up next, or else counted for a routine waiting on this workout.
  const picked = params.get('routine') && params.get('entry') ? { routineId: params.get('routine')!, entryId: params.get('entry')! } : null;
  const routinesSettled = !!picked || !routines.isPending;
  const initial = useMemo(() => {
    if (!w.data || !routinesSettled) return null;
    const ctx = picked ?? routineContextFor(workoutId, routines.data ?? [], new Date(), pendingRuns(outbox), user.settings.weekStart);
    const exercises: Record<string, SnapshotExercise> = {};
    for (const [id, e] of Object.entries(w.data.exercises)) exercises[id] = {
      name: e.name, equipment: e.equipment, instructions: e.instructions,
      images: e.images, primaryMuscles: e.primaryMuscles, secondaryMuscles: e.secondaryMuscles, cues: e.cues,
    };
    const { workout } = w.data;
    return createPlayer({
      id: uid(), userId: user.id, workoutId: workout.id, workoutName: workout.name, icon: workout.icon,
      routineId: ctx?.routineId ?? null, routineEntryId: ctx?.entryId ?? null,
      items: withLeadIn(workout.items, user.settings.leadInSeconds), exercises, joinRests: user.settings.joinRests, now: Date.now(),
    });
    // Built once: later refetches mustn't restart the session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [!!w.data, routinesSettled, user.id]);
  if (w.isError) {
    return (
      <main className="editor">
        <FormError error={w.error} />
        <Link className="btn btn-quiet" to="/workouts">Back to workouts</Link>
      </main>
    );
  }
  if (!initial) return <div className="center-load">Loading workout…</div>;
  return <Player key={initial.id} user={user} initial={initial} />;
}

// ── The player ──

function Player({ user, initial }: { user: PublicUser; initial: PlayerState }) {
  const settings = user.settings;
  const p = usePlayer(initial, settings);
  const { state, now } = p;
  const running = state.phase === 'running';
  // Keep-screen-on starts from the setting and can be switched for this workout with the chip.
  const [awake, setAwake] = useState(settings.keepAwake);
  const wake = useWakeLock(running && awake);
  const toast = useToast();
  const wide = useMediaQuery('(min-width: 1000px) and (orientation: landscape)');
  const [sheet, setSheet] = useState<'end' | null>(null);
  // The exercise whose details are open. The clock keeps running, so the sheet holds on to it if the step changes underneath.
  const [infoStep, setInfoStep] = useState<Extract<FlatStep, { kind: 'exercise' }> | null>(null);
  const navigate = useNavigate();
  const { workoutId } = useParams();

  // Once running, live at /play so a reload resumes straight into the session.
  useEffect(() => {
    if (running && workoutId) navigate('/play', { replace: true });
  }, [running, workoutId, navigate]);

  // Ask before closing the tab mid-workout (progress is saved either way).
  useEffect(() => {
    if (!running) return;
    const h = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [running]);

  if (state.phase === 'ready') {
    return (
      <StartScreen
        state={state}
        onStart={() => {
          if (awake) wake.kick();
          p.start();
        }}
      />
    );
  }
  if (state.phase === 'finished') return <FinishedRedirect state={state} />;

  const steps = stepsOf(state);
  const step = currentStep(state)!;
  const timed = isTimed(step);
  const left = remainingMs(state, now) ?? 0;
  const total = timed ? stepDurationMs(step) : 0;
  const warnMs = settings.warnSeconds * 1000;
  const final = timed && left <= warnMs && total > warnMs;
  const nextUp = steps[state.index + 1] ?? null;
  const nextExerciseAt = steps.findIndex((s, i) => i > state.index && s.kind === 'exercise');
  const nextExercise = steps[nextExerciseAt] ?? null;
  const exerciseTotal = steps.filter((s) => s.kind === 'exercise').length;
  const exercisesDone = steps.slice(0, state.index).filter((s) => s.kind === 'exercise').length;
  const restBeforeIt = steps
    .slice(state.index + 1, nextExercise ? nextExerciseAt : steps.length)
    .reduce((sum, s) => sum + (s.kind === 'rest' ? s.durationS : 0), 0);
  const ex = (s: FlatStep | null) => (s && s.kind === 'exercise' ? state.exercises[s.exerciseId] : undefined);
  const log = correctableLog(state);
  const preview = nextBlockPreview(state);

  // A rest that leads into a new superset: time to set up different equipment.
  const changeover = step.kind === 'rest' && preview ? preview : null;
  const phaseClass = (step.kind === 'rest' ? (final ? 'final' : 'rest') : timed ? (final ? 'final timed' : 'timed') : 'work') + (changeover ? ' changeover' : '');
  const fillPct = timed && total > 0 ? Math.max(0, Math.min(100, (left / total) * 100)) : 0;
  const nextLabel = step.kind === 'rest' ? 'Skip rest' : 'Log set';
  const tapToLog = settings.tapToLog;
  // On a paused timer a tap resumes it (through the 3-2-1); it never logs or skips. Mid-countdown it does nothing.
  const onTap = () => (state.paused ? (p.countdown === null ? p.togglePause() : undefined) : p.next());

  const numeral =
    p.countdown !== null ? String(p.countdown) : step.kind === 'exercise' && step.targetType === 'reps' ? String(step.targetReps) : timer(left / 1000);
  const unit = p.countdown !== null ? '' : step.kind === 'exercise' && step.targetType === 'reps' ? 'reps' : '';
  // Timers keep one size whether they read 1:30 or 45, so the number doesn't jump when it passes a minute.
  // The 3-2-1 before resuming takes the size of the number it stands in for.
  const counts = step.kind === 'exercise' && step.targetType === 'reps';
  const usual = counts ? String(step.targetReps) : timer(left / 1000);
  const fit = !counts ? (usual.length > 4 ? 0.5 : 0.6) : usual.length <= 2 ? 1 : usual.length === 3 ? 0.78 : 0.6;

  const title =
    step.kind === 'rest'
      ? final
        ? 'Get ready'
        : changeover
          ? `Set up ${changeover.label}`
          : (step.label ?? 'Rest')
      : (ex(step)?.name ?? 'Exercise');

  const mainContent = (
    <>
      <span className="ex-name">{title}</span>
      <span className="big-slot" style={{ '--fit': fit } as CSSProperties}>
        <span className={`big${state.paused && p.countdown === null ? ' paused' : ''}`} aria-live="off">
          {numeral}
          {unit && <small>{unit}</small>}
        </span>
      </span>
      {step.kind === 'exercise' ? (
        <>
          <span className="load">{step.targetWeight != null ? `${step.targetWeight} kg` : 'Bodyweight'}</span>
          {(step.tempo || step.rir) && (
            <span className="cues">
              {step.tempo && <Cue label="Tempo" value={step.tempo} />}
              {step.rir && <Cue label="Reps in reserve" value={step.rir} />}
            </span>
          )}
          {tapToLog && settings.showTapHint && !state.paused && <span className="tap-hint">Tap anywhere to {step.targetType === 'timed' ? 'finish early' : 'log the set'}</span>}
        </>
      ) : changeover ? (
        <>
          <Changeover preview={changeover} />
          <NextLine step={nextUp} name={ex(nextUp)?.name} />
        </>
      ) : (
        <NextLine step={nextUp} name={ex(nextUp)?.name} />
      )}
      {state.paused && p.countdown === null && <span className="paused-label">Paused{tapToLog && ', tap to resume'}</span>}
    </>
  );

  const controls = (
    <div className="controls">
      <div className="ctrl-wrap">
        <button className="ctrl" type="button" onClick={p.back} disabled={state.index === 0} aria-label="Previous step">
          <svg viewBox="0 0 24 24"><path d="M6 5h2v14H6zM20 5v14L9 12z" /></svg>
        </button>
        <span>Back</span>
      </div>
      <div className="ctrl-wrap">
        <button className="ctrl" type="button" onClick={p.togglePause} aria-label={state.paused ? 'Resume' : 'Pause'}>
          {state.paused ? <svg viewBox="0 0 24 24"><path d="M7 5l12 7-12 7z" /></svg> : <svg viewBox="0 0 24 24"><path d="M7 5h4v14H7zM13 5h4v14h-4z" /></svg>}
        </button>
        <span>{p.countdown !== null ? 'Cancel' : state.paused ? 'Resume' : 'Pause'}</span>
      </div>
      <div className="ctrl-wrap">
        <button className="ctrl ctrl-next" type="button" onClick={p.next} aria-label={nextLabel}>
          <svg viewBox="0 0 24 24"><path d="M4 5l11 7-11 7zM16 5h2v14h-2z" /></svg>
        </button>
        <span>{nextLabel}</span>
      </div>
    </div>
  );

  const logged = log && (
    <div className="logged">
      <div className="lbl"><b>Logged: {state.exercises[log.exerciseId]?.name ?? 'last set'}</b><span>Change it if you did something different</span></div>
      <div className="steppers">
        {log.plannedDurationS != null ? (
          <Stepper value={log.actualDurationS ?? 0} unit="s" step={5} label="seconds" onChange={(v) => p.adjust(log.stepIndex, { actualDurationS: v })} />
        ) : (
          <Stepper value={log.actualReps ?? 0} unit="reps" step={1} label="reps" onChange={(v) => p.adjust(log.stepIndex, { actualReps: v })} />
        )}
        {log.plannedWeight != null && <Stepper value={log.actualWeight ?? 0} unit="kg" step={1} label="weight" onChange={(v) => p.adjust(log.stepIndex, { actualWeight: v })} />}
      </div>
    </div>
  );

  const topBar = (
    <div className="p-top">
      <button className="icon-btn" type="button" aria-label="End workout" onClick={() => setSheet('end')}><Icon name="close" /></button>
      <div className="where">
        {step.superset ? (
          <>
            <b>{step.superset.label}</b>Round {step.superset.round} of {step.superset.rounds}
          </>
        ) : (
          <>
            <b>{state.workoutName}</b>
            {!wide && <>Step {state.index + 1} of {steps.length}</>}
          </>
        )}
      </div>
      {step.kind === 'exercise' && (
        <button className="icon-btn" type="button" aria-label="Exercise details" onClick={() => setInfoStep(step)}>
          <Icon name="info" />
        </button>
      )}
      {wide && (
        <div className="p-mid" aria-live="off">
          <b>{duration(elapsedMs(state, now))}</b>
          <span>Step {state.index + 1} of {steps.length}</span>
        </div>
      )}
      <WakeChip
        wanted={awake}
        status={wake.status}
        onToggle={() => {
          if (awake && wake.status !== 'on') return wake.kick(); // wanted but not working yet: try again
          setAwake(!awake);
          if (!awake) wake.kick();
          toast(awake ? 'The screen can turn off now' : 'The screen stays on during this workout');
        }}
      />
    </div>
  );

  const progress = (
    <div className="progress" role="progressbar" aria-label="Workout progress" aria-valuemin={0} aria-valuemax={exerciseTotal} aria-valuenow={exercisesDone}>
      {progressSegments(steps).map((seg) => (
        <span key={seg.cells[0]} className={seg.rounds ? 'seg seg-superset' : 'seg'} style={{ flexGrow: seg.cells.length }}>
          <span className="cells">
            {seg.cells.map((j) => <i key={j} className={j === state.index ? 'cur' : j < state.index ? 'done' : undefined} />)}
          </span>
          {seg.rounds > 1 &&
            Array.from({ length: seg.rounds - 1 }, (_, k) => <b key={k} style={{ left: `${((k + 1) / seg.rounds) * 100}%` }} />)}
        </span>
      ))}
    </div>
  );

  const tapArea = tapToLog ? (
    <button className="tap-area" type="button" onClick={onTap} aria-label={state.paused ? (p.countdown === null ? 'Resume' : 'Resuming') : nextLabel}>{mainContent}</button>
  ) : (
    <div className="tap-area">{mainContent}</div>
  );

  return (
    <div
      className={`player ${phaseClass}${wide ? ' t-player' : ''}`}
      // After a reload the keep-awake video can't start until the next tap; any tap retries it.
      onPointerDown={() => awake && wake.status !== 'on' && wake.kick()}
    >
      {timed && <div className="field-fill" style={{ height: `${fillPct}%`, right: wide ? 360 : 0 }} />}
      {wide ? (
        <>
          <div className="t-main">
            {topBar}
            {progress}
            {tapArea}
          </div>
          <aside className="t-panel">
            <div className="t-section">{controls}</div>
            <div className="t-scroll">
              <section className="t-section">
                <RoundPanel state={state} />
                {preview && !changeover && <Preview preview={preview} />}
              </section>
              {logged && <div className="t-section">{logged}</div>}
              {step.kind === 'exercise' && (ex(step)?.cues ?? step.notes) && (
                <section className="t-section">
                  <h2 className="t-h">Form guide</h2>
                  <CuesBlock step={step} exercise={ex(step)} compact />
                </section>
              )}
            </div>
          </aside>
        </>
      ) : (
        <>
          {topBar}
          {progress}
          {tapArea}
          <div className="p-bottom">
            {preview && !changeover && <Preview preview={preview} />}
            {logged}
            {!logged && step.kind === 'exercise' && (
              <div className="next">
                <span>Next</span>
                <span>
                  {restBeforeIt > 0 && <span className="next-rest">Rest {restBeforeIt} s</span>}
                  {nextExercise ? <NextSummary step={nextExercise} name={ex(nextExercise)?.name} /> : <b>Finish</b>}
                </span>
              </div>
            )}
            {controls}
          </div>
        </>
      )}

      {infoStep && (
        <Sheet title={ex(infoStep)?.name ?? 'Exercise'} onClose={() => setInfoStep(null)}>
          <CuesBlock step={infoStep} exercise={ex(infoStep)} />
        </Sheet>
      )}
      {sheet === 'end' && (
        <Sheet title="End this workout?" onClose={() => setSheet(null)}>
          <p className="muted">
            {loggedSets(state).length
              ? `You’ve logged ${loggedSets(state).length} set${loggedSets(state).length === 1 ? '' : 's'}. Keep them as a shorter session, or throw this session away.`
              : 'Nothing has been logged yet.'}
          </p>
          {loggedSets(state).length > 0 && (
            <button className="btn btn-primary btn-block" type="button" onClick={() => (setSheet(null), p.finishNow())}>End and keep my sets</button>
          )}
          <DiscardButton state={state} />
          <button className="btn btn-block" type="button" onClick={() => setSheet(null)}>Keep going</button>
        </Sheet>
      )}
    </div>
  );
}

function DiscardButton({ state }: { state: PlayerState }) {
  const navigate = useNavigate();
  const allowNext = useAllowNextNavigation();
  return (
    <button
      className="btn btn-quiet btn-block"
      type="button"
      onClick={() => {
        discardActive(state.userId, state.id);
        announce();
        allowNext();
        navigate('/', { replace: true });
      }}
    >
      Discard this session
    </button>
  );
}

function Stepper({ value, unit, step, label, onChange }: { value: number; unit: string; step: number; label: string; onChange: (v: number) => void }) {
  return (
    <div className="stepper">
      <button type="button" aria-label={`Less ${label}`} onClick={() => onChange(Math.max(0, value - step))}>−</button>
      <span aria-live="polite">{value}<small>{unit}</small></span>
      <button type="button" aria-label={`More ${label}`} onClick={() => onChange(value + step)}>+</button>
    </div>
  );
}

function WakeChip({ wanted, status, onToggle }: { wanted: boolean; status: 'on' | 'off' | 'failed'; onToggle: () => void }) {
  const on = wanted && status === 'on';
  const label = !wanted ? 'Screen off' : on ? 'Screen on' : 'Screen may sleep';
  return (
    <button
      className={`wake${on ? '' : ' wake-off'}`}
      type="button"
      role="switch"
      aria-checked={wanted}
      onClick={onToggle}
      aria-label={`Keep the screen on: ${label}`}
      title={!wanted ? 'Tap to keep the screen on' : on ? 'Tap to let the screen turn off' : 'Tap to try keeping the screen on again'}
    >
      <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M2 12h2M20 12h2" /></svg>
      <span className="wake-text">{label}</span>
    </button>
  );
}

function NextSummary({ step, name }: { step: FlatStep; name?: string }) {
  if (step.kind === 'rest') return <><b>{step.label ?? 'Rest'} {step.durationS} s</b></>;
  const target = step.targetType === 'reps' ? `${step.targetReps} reps` : `${step.targetDurationS} s`;
  return (
    <>
      <b>{name ?? 'Exercise'}</b>, {target}
      {step.targetWeight != null ? ` at ${step.targetWeight} kg` : ''}
    </>
  );
}

/** On a rest: the next exercise, big enough to read from the bench. */
function NextLine({ step, name }: { step: FlatStep | null; name?: string }) {
  if (!step) return <span className="next-line">Next: <b>Finish</b></span>;
  if (step.kind === 'exercise') {
    return (
      <>
        <span className="load">Next: {name}</span>
        <span className="cues">
          <Cue label={step.targetType === 'reps' ? 'Reps' : 'Hold'} value={step.targetType === 'reps' ? String(step.targetReps) : `${step.targetDurationS} s`} />
          {step.targetWeight != null && <Cue label="Weight" value={`${step.targetWeight} kg`} />}
          {step.tempo && <Cue label="Tempo" value={step.tempo} />}
        </span>
      </>
    );
  }
  return (
    <span className="next-line">
      Next: <NextSummary step={step} name={name} />
    </span>
  );
}

function CuesBlock({ step, exercise, compact }: { step: Extract<FlatStep, { kind: 'exercise' }>; exercise?: SnapshotExercise; compact?: boolean }) {
  // The exercise's cues; sessions started before cues moved to exercises have them on the step.
  const cues = exercise?.cues ?? step.notes;
  const equipment = step.equipmentNote ?? exercise?.equipment.map((e) => e[0]!.toUpperCase() + e.slice(1)).join(', ');
  return (
    <div className={`cues-block${compact ? ' compact' : ''}`}>
      {!compact && exercise?.images && exercise.images.length > 0 && <ExercisePhotos images={exercise.images} name={exercise.name} />}
      {!compact && exercise?.primaryMuscles && exercise.primaryMuscles.length > 0 && (
        <p className="small">
          <b>Works:</b> {[...exercise.primaryMuscles, ...(exercise.secondaryMuscles ?? [])].map((m) => m[0]!.toUpperCase() + m.slice(1)).join(', ')}
        </p>
      )}
      {!compact && equipment && <p className="small"><b>Equipment:</b> {equipment}</p>}
      {!compact && exercise && exercise.instructions.length > 0 && (
        <section className="ex-section">
          <h3 className="h3">How to do it</h3>
          <ol className="instructions">{exercise.instructions.map((s, i) => <li key={i}>{s}</li>)}</ol>
        </section>
      )}
      {cues && (compact ? <Markdown text={cues} /> : (
        <section className="ex-section">
          <h3 className="h3">Your form cues</h3>
          <Markdown text={cues} />
        </section>
      ))}
      {!compact && !cues && !equipment && !exercise?.instructions.length && !exercise?.images?.length && <p className="muted">No details for this exercise.</p>}
    </div>
  );
}

/** A labelled number: label on top, value below, with a divider before the next one. */
function Cue({ label, value }: { label: string; value: string }) {
  return (
    <span className="cue">
      <small>{label}</small>
      <b>{value}</b>
    </span>
  );
}

/**
 * The progress bar in pieces, one cell per exercise (rests aren't drawn): each
 * superset is its own piece with a tick per round, and runs of plain
 * exercises between them share one. `cells` are the exercises' step indexes.
 */
function progressSegments(steps: FlatStep[]): { cells: number[]; rounds: number }[] {
  const out: { cells: number[]; rounds: number; key: string }[] = [];
  steps.forEach((st, i) => {
    if (st.kind !== 'exercise') return;
    const key = st.superset ? `s${st.blockIndex}` : 'plain';
    const last = out[out.length - 1];
    if (last && last.key === key) last.cells.push(i);
    else out.push({ cells: [i], rounds: st.superset?.rounds ?? 0, key });
  });
  return out;
}

/** The changeover rest: the next superset's equipment, big enough to read from across the room. */
function Changeover({ preview }: { preview: { label: string; items: string[] } }) {
  return (
    <div className="changeover-card">
      {preview.items.length ? (
        <ul className="gear">
          {preview.items.map((it) => <li key={it}>{it}</li>)}
        </ul>
      ) : (
        <p className="gear-none">No equipment needed</p>
      )}
    </div>
  );
}

function Preview({ preview }: { preview: { label: string; items: string[] } }) {
  return (
    <div className="preview">
      <span>Coming up: <b>{preview.label}</b></span>
      <span>{preview.items.length ? preview.items.join(', ') : 'No equipment'}</span>
    </div>
  );
}

/** How many exercises (counting Finish) the tablet side panel lists under Up next. */
const UP_NEXT = 5;

/** Tablet side panel: the exercises that follow, with a line wherever there's a rest, ending with Finish. */
function RoundPanel({ state }: { state: PlayerState }) {
  const after = stepsOf(state).slice(state.index + 1);
  const list: FlatStep[] = [];
  let shown = 0;
  for (const s of after) {
    if (shown === UP_NEXT) break;
    list.push(s);
    if (s.kind === 'exercise') shown++;
  }
  const more = after.slice(list.length).filter((s) => s.kind === 'exercise').length;
  return (
    <>
      <h2 className="t-h">Up next</h2>
      <ul className="t-steps">
        {list.map((s, k) => {
          const key = state.index + 1 + k;
          if (s.kind === 'rest') return <li key={key} className="rest">{s.label ?? 'Rest'} {s.durationS} s</li>;
          const v = `${s.targetType === 'reps' ? s.targetReps : s.targetDurationS + ' s'}${s.targetWeight != null ? ` × ${s.targetWeight} kg` : ''}`;
          return (
            <li key={key}>
              <span className="mk" />
              <span>
                {state.exercises[s.exerciseId]?.name ?? 'Exercise'}
                {s.superset && <span className="t-round">{s.superset.label ? `${s.superset.label}, ` : ''}round {s.superset.round} of {s.superset.rounds}</span>}
              </span>
              <span className="v">{v}</span>
            </li>
          );
        })}
        {shown < UP_NEXT && (
          <li className="finish">
            <span className="mk" />
            <span>Finish</span>
          </li>
        )}
      </ul>
      {more > 0 && <div className="sub">and {more} more {more === 1 ? 'exercise' : 'exercises'}</div>}
    </>
  );
}

// ── Before and after ──

/** The "i" beside a set's name: its exercises with their reps or time and weight. Opens on hover or tap, closes on a second tap, Escape or a tap elsewhere. */
function SetInfo({ label, exercises }: { label: string; exercises: { name: string; target: string }[] }) {
  const [pinned, setPinned] = useState(false);
  const [hover, setHover] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => {
    if (!pinned) return;
    const away = (e: Event) => { if (!root.current?.contains(e.target as Node)) setPinned(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setPinned(false); };
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('pointerdown', away); document.removeEventListener('keydown', esc); };
  }, [pinned]);
  if (!exercises.length) return null;
  const open = pinned || hover;
  return (
    <div className="set-info" ref={root} onPointerEnter={(e) => e.pointerType === 'mouse' && setHover(true)} onPointerLeave={() => setHover(false)}>
      <button type="button" className="info-btn" aria-label={`What’s in ${label}`} aria-expanded={open} aria-controls={id} onClick={() => setPinned(!pinned)} />
      {open && (
        <ul className="info-pop" id={id}>
          {exercises.map((x, i) => <li key={i}><span className="n">{x.name}</span><span className="v">{x.target}</span></li>)}
        </ul>
      )}
    </div>
  );
}

function StartScreen({ state, onStart }: { state: PlayerState; onStart: () => void }) {
  const groups = equipmentChecklist(state);
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const est = estimateWorkoutSeconds(state.items);
  return (
    <main className="editor start-screen">
      <header className="topbar editor-bar">
        <Link className="icon-btn" to={`/workouts/${state.workoutId}`} aria-label="Back"><Icon name="back" /></Link>
        <h1 className="h2">{state.icon ? `${state.icon} ` : ''}{state.workoutName}</h1>
      </header>
      <p className="muted">About {formatMinutes(est)}, {stepsOf(state).length} steps.</p>
      {groups.length > 0 ? (
        <section className="section">
          <h2 className="h3">Get your equipment ready</h2>
          <div className="checklist">
            {groups.map((g, i) => (
              <div key={i} className="check-group">
                <div className="check-label"><span>{g.label}</span><SetInfo label={g.label} exercises={g.exercises} /></div>
                {g.items.map((item) => {
                  const key = `${i}|${item}`;
                  return (
                    <label key={key} className="check-item">
                      <input type="checkbox" checked={!!checked[key]} onChange={(e) => setChecked({ ...checked, [key]: e.target.checked })} />
                      <span>{item}</span>
                    </label>
                  );
                })}
              </div>
            ))}
          </div>
        </section>
      ) : (
        <p className="section muted">No equipment needed.</p>
      )}
      <div className="start-footer">
        <button className="btn btn-primary btn-block start-btn" type="button" onClick={onStart}>Start workout</button>
      </div>
    </main>
  );
}

/** Hands a finished session to the review screen (saved first, so a reload can't lose it). */
function FinishedRedirect({ state }: { state: PlayerState }) {
  const navigate = useNavigate();
  const allowNext = useAllowNextNavigation();
  useEffect(() => {
    addFinished(state);
    clearActive(state.userId);
    announce();
    allowNext();
    navigate(`/review/${state.id}`, { replace: true });
  }, [state, navigate, allowNext]);
  return <div className="center-load">Saving…</div>;
}
