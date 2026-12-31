// The workout player as plain data + pure functions, so it can be saved after
// every change, restored after a reload, and tested without a browser.
import { type FlatStep, flattenWorkout } from './engine.ts';
import type { SessionUpload, WorkoutItem } from './workouts.ts';

export type SnapshotExercise = {
  name: string;
  equipment: string[];
  instructions: string[];
  /** For the info sheet in the player; absent in sessions started before they were kept. */
  images?: string[];
  primaryMuscles?: string[];
  secondaryMuscles?: string[];
  /** Your form cues, kept with the exercise; absent in sessions started before they moved there. */
  cues?: string | null;
};

export type SetLog = {
  stepIndex: number;
  itemId: string;
  exerciseId: string;
  round: number | null;
  plannedReps: number | null;
  actualReps: number | null;
  plannedWeight: number | null;
  actualWeight: number | null;
  plannedDurationS: number | null;
  actualDurationS: number | null;
  completedAt: number;
};

export type PlayerState = {
  version: 1;
  id: string;
  userId: string;
  workoutId: string;
  workoutName: string;
  icon: string;
  /** The routine this session counts for, if any (absent in sessions saved before routines existed). */
  routineId?: string | null;
  routineEntryId?: string | null;
  items: WorkoutItem[];
  exercises: Record<string, SnapshotExercise>;
  /** Rests that follow each other run as one (fixed when the session starts). */
  joinRests?: boolean;
  phase: 'ready' | 'running' | 'finished';
  index: number;
  /** ms timestamps */
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  /** When the current step began (for timing timed exercises the user ends early). */
  stepStartedAt: number | null;
  /** Timed steps: when the timer runs out. Null while paused or on a reps step. */
  endsAt: number | null;
  /** Timed steps while paused: what was left. */
  remainingMs: number | null;
  paused: boolean;
  pausedAt: number | null;
  pausedTotalMs: number;
  warned: boolean;
  logs: Record<number, SetLog>;
};

export type PlayerEvent =
  | { type: 'warn'; next: FlatStep | null }
  | { type: 'timerEnd' }
  | { type: 'finished' };

const cache = new WeakMap<WorkoutItem[], FlatStep[]>();
/** The flattened step list (memoised per snapshot). */
const joinedCache = new WeakMap<WorkoutItem[], FlatStep[]>();

export function stepsOf(s: Pick<PlayerState, 'items' | 'joinRests'>): FlatStep[] {
  const memo = s.joinRests ? joinedCache : cache;
  let steps = memo.get(s.items);
  if (!steps) {
    steps = flattenWorkout(s.items);
    if (s.joinRests) steps = joinRestSteps(steps);
    memo.set(s.items, steps);
  }
  return steps;
}

/**
 * Rests that follow each other become one, lasting as long as all of them together.
 * It keeps the first one's place in the workout, and the first name any of them has.
 */
export function joinRestSteps(steps: FlatStep[]): FlatStep[] {
  const out: FlatStep[] = [];
  for (const step of steps) {
    const prev = out[out.length - 1];
    if (step.kind !== 'rest' || prev?.kind !== 'rest') {
      out.push(step);
      continue;
    }
    // Still in the same round: take the later position, so the end of a block is still recognised.
    const sameRound = prev.superset && step.superset && prev.superset.id === step.superset.id && prev.superset.round === step.superset.round;
    out[out.length - 1] = { ...prev, durationS: prev.durationS + step.durationS, label: prev.label ?? step.label, superset: sameRound ? step.superset : prev.superset };
  }
  return out;
}

export function currentStep(s: PlayerState): FlatStep | null {
  return stepsOf(s)[s.index] ?? null;
}

export function isTimed(step: FlatStep | null): boolean {
  return !!step && (step.kind === 'rest' || step.targetType === 'timed');
}

export function stepDurationMs(step: FlatStep): number {
  if (step.kind === 'rest') return step.durationS * 1000;
  return (step.targetDurationS ?? 0) * 1000;
}

/**
 * A workout that starts on a timed exercise starts the clock the moment you press start,
 * before you're in position. With `seconds` above 0, a "Get ready" rest goes in front,
 * which then runs like any other rest. A workout that already opens with a rest is left alone.
 */
export function withLeadIn(items: WorkoutItem[], seconds: number): WorkoutItem[] {
  const first = items[0];
  if (seconds <= 0 || !first || first.kind === 'rest') return items;
  const step = first.kind === 'superset' ? first.items.find((c) => c.kind === 'exercise') : first;
  if (!step || step.kind !== 'exercise' || step.targetType !== 'timed') return items;
  return [{ kind: 'rest', id: 'lead-in', durationS: seconds, label: 'Get ready' }, ...items];
}

export function createPlayer(init: {
  id: string;
  userId: string;
  workoutId: string;
  workoutName: string;
  icon: string;
  routineId?: string | null;
  routineEntryId?: string | null;
  items: WorkoutItem[];
  exercises: Record<string, SnapshotExercise>;
  joinRests?: boolean;
  now: number;
}): PlayerState {
  return {
    version: 1,
    ...init,
    phase: 'ready',
    index: 0,
    createdAt: init.now,
    startedAt: null,
    finishedAt: null,
    stepStartedAt: null,
    endsAt: null,
    remainingMs: null,
    paused: false,
    pausedAt: null,
    pausedTotalMs: 0,
    warned: false,
    logs: {},
  };
}

function enter(s: PlayerState, index: number, now: number): PlayerState {
  const step = stepsOf(s)[index] ?? null;
  return {
    ...s,
    index,
    stepStartedAt: now,
    endsAt: isTimed(step) ? now + stepDurationMs(step!) : null,
    remainingMs: null,
    paused: false,
    pausedAt: null,
    pausedTotalMs: s.paused && s.pausedAt ? s.pausedTotalMs + (now - s.pausedAt) : s.pausedTotalMs,
    warned: false,
  };
}

export function start(s: PlayerState, now: number): PlayerState {
  if (s.phase !== 'ready') return s;
  return enter({ ...s, phase: 'running', startedAt: now }, 0, now);
}

/** Records the current step as done (as planned, unless already corrected). */
function logCurrent(s: PlayerState, now: number): PlayerState {
  const step = currentStep(s);
  if (!step || step.kind !== 'exercise') return s;
  const prev = s.logs[s.index];
  // A timed exercise ended early counts the seconds actually done.
  const left = remainingMs(s, now) ?? 0;
  const doneS = Math.round((stepDurationMs(step) - left) / 1000);
  const log: SetLog = {
    stepIndex: s.index,
    itemId: step.id,
    exerciseId: step.exerciseId,
    round: step.superset?.round ?? null,
    plannedReps: step.targetReps,
    actualReps: prev?.actualReps ?? step.targetReps,
    plannedWeight: step.targetWeight,
    actualWeight: prev?.actualWeight ?? step.targetWeight,
    plannedDurationS: step.targetDurationS,
    actualDurationS:
      step.targetType === 'timed'
        ? (prev?.actualDurationS ?? Math.min(step.targetDurationS ?? 0, Math.max(0, doneS)))
        : null,
    completedAt: now,
  };
  return { ...s, logs: { ...s.logs, [s.index]: log } };
}

/** Log the current set (or skip the rest) and move on. Finishes after the last step. */
export function next(s: PlayerState, now: number): { state: PlayerState; events: PlayerEvent[] } {
  if (s.phase !== 'running') return { state: s, events: [] };
  const logged = logCurrent(s, now);
  if (s.index >= stepsOf(s).length - 1) {
    return {
      state: { ...logged, phase: 'finished', finishedAt: now, endsAt: null, remainingMs: null, paused: false, pausedAt: null },
      events: [{ type: 'finished' }],
    };
  }
  return { state: enter(logged, s.index + 1, now), events: [] };
}

export function back(s: PlayerState, now: number): PlayerState {
  if (s.phase !== 'running' || s.index === 0) return s;
  // Redoing a timed exercise counts the seconds done this time, not the shortened time from skipping it before.
  const at = s.index - 1;
  const log = s.logs[at];
  const redone = log && log.actualDurationS != null ? { ...s, logs: { ...s.logs, [at]: { ...log, actualDurationS: null } } } : s;
  return enter(redone, at, now);
}

export function pause(s: PlayerState, now: number): PlayerState {
  if (s.phase !== 'running' || s.paused) return s;
  return { ...s, paused: true, pausedAt: now, remainingMs: s.endsAt !== null ? Math.max(0, s.endsAt - now) : null, endsAt: null };
}

/** Called once the 3-2-1 countdown has finished. */
export function resume(s: PlayerState, now: number): PlayerState {
  if (s.phase !== 'running' || !s.paused) return s;
  return {
    ...s,
    paused: false,
    pausedAt: null,
    pausedTotalMs: s.pausedTotalMs + (s.pausedAt ? now - s.pausedAt : 0),
    endsAt: s.remainingMs !== null ? now + s.remainingMs : null,
    remainingMs: null,
  };
}

export function remainingMs(s: PlayerState, now: number): number | null {
  if (s.paused) return s.remainingMs;
  return s.endsAt === null ? null : Math.max(0, s.endsAt - now);
}

/**
 * Advances time. Emits the warning once when the timer gets inside the
 * warning window, and moves on when it runs out. Only one step is advanced
 * per call, so a long time in the background never skips past a reps set.
 */
export function tick(s: PlayerState, now: number, warnSeconds: number): { state: PlayerState; events: PlayerEvent[] } {
  if (s.phase !== 'running' || s.paused || s.endsAt === null) return { state: s, events: [] };
  const left = s.endsAt - now;
  const events: PlayerEvent[] = [];
  let state = s;
  const dur = stepDurationMs(currentStep(s)!);
  if (!s.warned && warnSeconds > 0 && left <= warnSeconds * 1000 && left > 0 && dur > warnSeconds * 1000) {
    state = { ...state, warned: true };
    events.push({ type: 'warn', next: stepsOf(s)[s.index + 1] ?? null });
  }
  if (left <= 0) {
    events.push({ type: 'timerEnd' });
    const r = next(state, now);
    return { state: r.state, events: [...events, ...r.events] };
  }
  return { state, events };
}

/** Corrects the log of an already-done set (during the following rest, or at the end). */
export function adjustLog(s: PlayerState, stepIndex: number, patch: Partial<Pick<SetLog, 'actualReps' | 'actualWeight' | 'actualDurationS'>>): PlayerState {
  const log = s.logs[stepIndex];
  if (!log) return s;
  const clean = <T extends number | null | undefined>(v: T, max: number) => (v == null ? v : Math.min(max, Math.max(0, Math.round(v * 10) / 10)));
  return {
    ...s,
    logs: {
      ...s.logs,
      [stepIndex]: {
        ...log,
        ...(patch.actualReps !== undefined ? { actualReps: clean(patch.actualReps, 999) } : {}),
        ...(patch.actualWeight !== undefined ? { actualWeight: clean(patch.actualWeight, 2000) } : {}),
        ...(patch.actualDurationS !== undefined ? { actualDurationS: clean(patch.actualDurationS, 36_000) } : {}),
      },
    },
  };
}

/** The set to show for correction while resting: the exercise step just before this rest. */
export function correctableLog(s: PlayerState): SetLog | null {
  const step = currentStep(s);
  if (!step || step.kind !== 'rest') return null;
  for (let i = s.index - 1; i >= 0; i--) {
    const prev = stepsOf(s)[i]!;
    if (prev.kind === 'exercise') return s.logs[i] ?? null;
  }
  return null;
}

/** Workout time so far, without pauses. */
export function elapsedMs(s: PlayerState, now: number): number {
  if (!s.startedAt) return 0;
  const end = s.finishedAt ?? now;
  const pausedNow = s.paused && s.pausedAt ? end - s.pausedAt : 0;
  return Math.max(0, end - s.startedAt - s.pausedTotalMs - pausedNow);
}

/** "12 reps × 20 kg", "45 s", "8 reps". */
export function targetText(step: { targetType: 'reps' | 'timed'; targetReps: number | null; targetDurationS: number | null; targetWeight: number | null }): string {
  const what = step.targetType === 'timed' ? `${step.targetDurationS ?? 0} s` : `${step.targetReps ?? 0} ${step.targetReps === 1 ? 'rep' : 'reps'}`;
  return step.targetWeight != null ? `${what} × ${step.targetWeight} kg` : what;
}

export type EquipmentGroup = { label: string; items: string[]; exercises: { name: string; target: string }[] };

/** Equipment to lay out before starting, grouped by block, in workout order; each group also lists its exercises and targets. */
export function equipmentChecklist(s: Pick<PlayerState, 'items' | 'exercises'>): EquipmentGroup[] {
  const groups: EquipmentGroup[] = [];
  const add = (list: string[], seen: Set<string>, values: string[]) => {
    for (const v of values) {
      const key = v.trim().toLowerCase();
      if (key && key !== 'bodyweight' && key !== 'body only' && !seen.has(key)) {
        seen.add(key);
        const t = v.trim();
        list.push(t[0]!.toUpperCase() + t.slice(1));
      }
    }
  };
  type Step = Extract<PlayerState['items'][number], { kind: 'exercise' }>;
  const fromStep = (step: Step) => (step.equipmentNote ? step.equipmentNote.split(',') : (s.exercises[step.exerciseId]?.equipment ?? []));
  const described = (step: Step) => ({ name: s.exercises[step.exerciseId]?.name ?? 'Exercise', target: targetText(step) });
  // Exercises outside a block, back to back (rests aside), share one "Main" group where they fall.
  let main: string[] = [];
  let mainEx: EquipmentGroup['exercises'] = [];
  let mainSeen = new Set<string>();
  const endMain = () => {
    if (main.length) groups.push({ label: 'Main', items: main, exercises: mainEx });
    main = [];
    mainEx = [];
    mainSeen = new Set();
  };
  for (const it of s.items) {
    if (it.kind === 'exercise') {
      add(main, mainSeen, fromStep(it));
      mainEx.push(described(it));
    }
    if (it.kind === 'superset') {
      endMain();
      const list: string[] = [];
      const seen = new Set<string>();
      const exercises: EquipmentGroup['exercises'] = [];
      for (const c of it.items) {
        if (c.kind !== 'exercise') continue;
        add(list, seen, fromStep(c));
        exercises.push(described(c));
      }
      if (list.length) groups.push({ label: it.label || 'Sets', items: list, exercises });
    }
  }
  endMain();
  return groups;
}

/**
 * The changeover before a superset: the next block's name and equipment. Shown
 * on the last step of a superset's last round, and on a standalone rest that
 * leads straight into a superset.
 */
export function nextBlockPreview(s: PlayerState): { label: string; items: string[] } | null {
  const step = currentStep(s);
  if (!step) return null;
  const endOfSuperset = !!step.superset && step.superset.round === step.superset.rounds && step.superset.position === step.superset.size;
  const standaloneRest = !step.superset && step.kind === 'rest';
  if (!endOfSuperset && !standaloneRest) return null;
  const nextBlock = s.items.slice(step.blockIndex + 1).find((it) => it.kind !== 'rest');
  if (!nextBlock || nextBlock.kind !== 'superset') return null;
  const [group] = equipmentChecklist({ items: [nextBlock], exercises: s.exercises });
  return { label: nextBlock.label || 'Sets', items: group?.items ?? [] };
}

export function loggedSets(s: PlayerState): SetLog[] {
  return Object.values(s.logs).sort((a, b) => a.stepIndex - b.stepIndex);
}

// ── After the workout ──


export function sessionUploadOf(s: PlayerState): SessionUpload {
  const ended = s.finishedAt ?? Date.now();
  const steps = stepsOf(s);
  return {
    workoutId: s.workoutId || null,
    routineId: s.routineId ?? null,
    routineEntryId: s.routineEntryId ?? null,
    workoutName: s.workoutName.slice(0, 80) || 'Workout',
    icon: s.icon.slice(0, 16),
    startedAt: s.startedAt ?? s.createdAt,
    endedAt: ended,
    durationMs: Math.min(24 * 3_600_000, elapsedMs(s, ended)),
    status: Object.keys(s.logs).length >= steps.filter((x) => x.kind === 'exercise').length ? 'completed' : 'ended_early',
    notes: null,
    items: s.items,
    exercises: s.exercises,
    logs: loggedSets(s).map((l) => ({
      ...l,
      actualReps: l.actualReps == null ? null : Math.round(l.actualReps),
      actualDurationS: l.actualDurationS == null ? null : Math.round(l.actualDurationS),
    })),
  };
}

export type TargetSuggestion = {
  itemId: string;
  exerciseId: string;
  kind: 'reps' | 'timed';
  planned: { reps: number | null; weight: number | null; durationS: number | null };
  suggested: { reps: number | null; weight: number | null; durationS: number | null };
  /** Per-round actuals, for showing "10, 9, 10". */
  rounds: { reps: number | null; weight: number | null; durationS: number | null }[];
  /** Every round matched the suggestion, so it's a safe default to apply. */
  consistent: boolean;
};

/**
 * For every exercise step where what you did differs from the plan, suggests
 * new targets: the last round's actual values, or the highest reps / weight if
 * any round went over the plan. Steps done as planned and timed exercises are
 * left out.
 */
export function targetSuggestions(s: PlayerState): TargetSuggestion[] {
  const steps = stepsOf(s);
  const byItem = new Map<string, SetLog[]>();
  for (const l of loggedSets(s)) byItem.set(l.itemId, [...(byItem.get(l.itemId) ?? []), l]);
  const out: TargetSuggestion[] = [];
  for (const [itemId, logs] of byItem) {
    const step = steps.find((x) => x.id === itemId);
    if (!step || step.kind !== 'exercise') continue;
    // Timed exercises are never suggested: ending one early shouldn't shorten the plan.
    if (step.targetType === 'timed') continue;
    const actual = (l: SetLog) => ({ reps: l.actualReps, weight: l.actualWeight, durationS: null });
    const planned = { reps: step.targetReps, weight: step.targetWeight, durationS: null };
    const same = (a: typeof planned, b: typeof planned) => a.reps === b.reps && a.weight === b.weight && a.durationS === b.durationS;
    const rounds = logs.map(actual);
    if (rounds.every((r) => same(r, planned))) continue;
    // The last round's values, except that going over the plan in any round suggests the highest one for all rounds.
    const last = rounds[rounds.length - 1]!;
    const higher = (pick: (r: typeof planned) => number | null) => {
      const plan = pick(planned);
      const vals = rounds.map(pick).filter((v): v is number => v != null);
      return plan != null && vals.some((v) => v > plan) ? Math.max(...vals) : pick(last);
    };
    const suggested = { reps: higher((r) => r.reps), weight: higher((r) => r.weight), durationS: last.durationS };
    out.push({ itemId, exerciseId: step.exerciseId, kind: 'reps', planned, suggested, rounds, consistent: rounds.every((r) => same(r, suggested)) });
  }
  return out;
}
