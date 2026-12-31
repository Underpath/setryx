import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  adjustLog,
  back,
  correctableLog,
  createPlayer,
  currentStep,
  elapsedMs,
  equipmentChecklist,
  next,
  nextBlockPreview,
  pause,
  remainingMs,
  resume,
  start,
  tick,
} from '../src/player.ts';
import type { WorkoutItem } from '../src/workouts.ts';

const ex = (id: string, exerciseId: string, extra: Partial<Extract<WorkoutItem, { kind: 'exercise' }>> = {}) =>
  ({
    kind: 'exercise', id, exerciseId, targetType: 'reps', targetReps: 10, targetDurationS: null, targetWeight: 8,
    tempo: null, rir: null, notes: null, equipmentNote: null, ...extra,
  }) as const;

const items: WorkoutItem[] = [
  {
    kind: 'superset', id: 's1', label: 'Chest', rounds: 2,
    items: [ex('press', 'e-press', { equipmentNote: 'Dumbbells 8 kg, Incline bench' }), { kind: 'rest', id: 'r1', durationS: 30, label: null }],
  },
  {
    kind: 'superset', id: 's2', label: 'Core', rounds: 1,
    items: [ex('plank', 'e-plank', { targetType: 'timed', targetReps: null, targetDurationS: 20, targetWeight: null }), { kind: 'rest', id: 'r2', durationS: 15, label: null }],
  },
];
const exercises = { 'e-press': { name: 'Press', equipment: ['dumbbell'], instructions: [] }, 'e-plank': { name: 'Plank', equipment: ['body only'], instructions: [] } };

const T0 = 1_000_000;
const fresh = () => start(createPlayer({ id: 's', userId: 'u', workoutId: 'w', workoutName: 'Push', icon: '', items, exercises, now: T0 - 5000 }), T0);

test('steps: press, rest, press, rest, plank (trailing rest dropped)', () => {
  let s = fresh();
  const seen: string[] = [];
  for (let i = 0; i < 10 && s.phase === 'running'; i++) {
    seen.push(currentStep(s)!.id);
    s = next(s, T0 + i * 1000).state;
  }
  assert.deepEqual(seen, ['press', 'r1', 'press', 'r1', 'plank']);
  assert.equal(s.phase, 'finished');
});

test('a reps set is logged as planned when you move on', () => {
  const s = next(fresh(), T0 + 40_000).state;
  assert.deepEqual([s.logs[0]!.actualReps, s.logs[0]!.actualWeight, s.logs[0]!.round], [10, 8, 1]);
  assert.equal(currentStep(s)!.kind, 'rest');
  assert.equal(remainingMs(s, T0 + 40_000), 30_000);
});

test('the set can be corrected during the rest, and the correction sticks', () => {
  let s = next(fresh(), T0).state; // now resting
  assert.equal(correctableLog(s)?.stepIndex, 0);
  s = adjustLog(s, 0, { actualReps: 9, actualWeight: 7.5 });
  assert.deepEqual([s.logs[0]!.actualReps, s.logs[0]!.actualWeight], [9, 7.5]);
  s = back(s, T0 + 1000); // back to the press and log it again
  s = next(s, T0 + 2000).state;
  assert.equal(s.logs[0]!.actualReps, 9, 'going back and forward keeps the correction');
});

test('rest timer: warning once, then moves on by itself', () => {
  let s = next(fresh(), T0).state; // rest of 30 s
  let r = tick(s, T0 + 10_000, 10);
  assert.equal(r.events.length, 0);
  r = tick(r.state, T0 + 20_500, 10);
  assert.equal(r.events[0]?.type, 'warn');
  if (r.events[0]?.type === 'warn') assert.equal(r.events[0].next?.id, 'press');
  r = tick(r.state, T0 + 21_000, 10);
  assert.equal(r.events.length, 0, 'warns only once');
  r = tick(r.state, T0 + 30_000, 10);
  assert.deepEqual(r.events.map((e) => e.type), ['timerEnd']);
  s = r.state;
  assert.equal(currentStep(s)!.id, 'press');
  assert.equal(currentStep(s)!.superset?.round, 2);
});

test('timer is based on timestamps: a frozen tab catches up', () => {
  const s = next(fresh(), T0).state;
  // No ticks for 45 s (screen off). One tick moves exactly one step.
  const r = tick(s, T0 + 45_000, 10);
  assert.equal(currentStep(r.state)!.id, 'press');
  assert.equal(r.state.endsAt, null, 'reps step has no timer');
});

test('pause keeps the remaining time; resume continues from there', () => {
  let s = next(fresh(), T0).state; // 30 s rest
  s = pause(s, T0 + 12_000);
  assert.equal(remainingMs(s, T0 + 50_000), 18_000, 'time stands still while paused');
  assert.equal(tick(s, T0 + 60_000, 10).events.length, 0);
  s = resume(s, T0 + 60_000);
  assert.equal(remainingMs(s, T0 + 61_000), 17_000);
  assert.equal(elapsedMs(s, T0 + 61_000), 61_000 - 48_000, 'paused time is not workout time');
});

test('a timed exercise ended early logs the seconds actually done', () => {
  let s = fresh();
  for (let i = 0; i < 4; i++) s = next(s, T0).state; // to the plank
  assert.equal(currentStep(s)!.id, 'plank');
  const r = next(s, T0 + 12_000);
  assert.equal(r.state.logs[4]!.actualDurationS, 12);
  assert.deepEqual(r.events.map((e) => e.type), ['finished']);
});

test('equipment checklist groups by block and skips bodyweight', () => {
  const groups = equipmentChecklist({ items, exercises });
  assert.deepEqual(groups.map((g) => [g.label, g.items]), [['Chest', ['Dumbbells 8 kg', 'Incline bench']]]);
  assert.equal(groups[0]!.exercises.length, 1);
  assert.match(groups[0]!.exercises[0]!.target, /^10 reps × 8 kg$/);
});

test('the equipment checklist follows workout order', () => {
  const mixed: WorkoutItem[] = [items[0]!, ex('curl', 'e-press', { equipmentNote: 'Kettlebell' })];
  assert.deepEqual(equipmentChecklist({ items: mixed, exercises }).map((g) => g.label), ['Chest', 'Main']);
});

test('target text covers reps, time and weight', async () => {
  const { targetText } = await import('../src/player.ts');
  assert.equal(targetText({ targetType: 'reps', targetReps: 12, targetDurationS: null, targetWeight: 20 }), '12 reps × 20 kg');
  assert.equal(targetText({ targetType: 'reps', targetReps: 1, targetDurationS: null, targetWeight: null }), '1 rep');
  assert.equal(targetText({ targetType: 'timed', targetReps: null, targetDurationS: 45, targetWeight: null }), '45 s');
});

test('a get-ready rest goes in front of a workout that starts on a timed exercise', async () => {
  const { withLeadIn } = await import('../src/player.ts');
  const timed = ex('hold', 'e-plank', { targetType: 'timed', targetReps: null, targetDurationS: 30, targetWeight: null });
  const reps = ex('press', 'e-press');
  const padded = withLeadIn([timed, reps], 10);
  assert.deepEqual(padded[0], { kind: 'rest', id: 'lead-in', durationS: 10, label: 'Get ready' });
  assert.equal(padded.length, 3);
  assert.equal(withLeadIn([timed, reps], 0).length, 2, 'off at 0');
  assert.equal(withLeadIn([reps, timed], 10).length, 2, 'first exercise is not timed');
  const rest: WorkoutItem = { kind: 'rest', id: 'r', durationS: 20, label: null };
  assert.equal(withLeadIn([rest, timed], 10).length, 2, 'already opens with a rest');
  const block: WorkoutItem = { kind: 'superset', id: 'b', label: 'Core', rounds: 2, items: [timed, rest] };
  assert.equal(withLeadIn([block], 10)[0]!.kind, 'rest', 'a block whose first exercise is timed');
  const s = start(createPlayer({ id: 's', userId: 'u', workoutId: 'w', workoutName: 'W', icon: '', items: padded, exercises, now: T0 - 5000 }), T0);
  assert.equal(currentStep(s)!.kind, 'rest');
  assert.equal(next(s, T0 + 3000).state.index, 1, 'skipping the rest moves on to the first exercise');
});

test('back-to-back rests run as one when asked to', () => {
  const rest = (id: string, durationS: number, label: string | null = null): WorkoutItem => ({ kind: 'rest', id, durationS, label });
  const list: WorkoutItem[] = [ex('a', 'e-press'), rest('r1', 30), rest('r2', 45, 'Shake out'), ex('b', 'e-press')];
  const make = (joinRests: boolean) => start(createPlayer({ id: 's', userId: 'u', workoutId: 'w', workoutName: 'W', icon: '', items: list, exercises, joinRests, now: T0 - 5000 }), T0);
  let apart = next(make(false), T0).state;
  assert.equal(remainingMs(apart, T0), 30_000);
  let joined = next(make(true), T0).state;
  assert.equal(remainingMs(joined, T0), 75_000);
  const step = currentStep(joined)!;
  assert.equal(step.kind === 'rest' && step.label, 'Shake out');
  apart = next(next(apart, T0).state, T0).state;
  joined = next(joined, T0).state;
  assert.equal(currentStep(apart)!.id, 'b');
  assert.equal(currentStep(joined)!.id, 'b', 'one skip passes both rests');
});

test('next-block preview shows on the last step of the last round', () => {
  let s = fresh();
  assert.equal(nextBlockPreview(s), null);
  for (let i = 0; i < 3; i++) s = next(s, T0).state; // press round 2... rest round 2
  assert.equal(currentStep(s)!.id, 'r1');
  assert.equal(nextBlockPreview(s)?.label, 'Core');
});

test('next-block preview also shows on a standalone rest before a superset', () => {
  const withRest: WorkoutItem[] = [items[0]!.kind === 'superset' ? { ...items[0]!, items: [items[0]!.items[0]!] } : items[0]!, { kind: 'rest', id: 'gap', durationS: 60, label: null }, items[1]!];
  let s = start(createPlayer({ id: 's', userId: 'u', workoutId: 'w', workoutName: 'Push', icon: '', items: withRest, exercises, now: T0 - 5000 }), T0);
  s = next(s, T0).state; // press round 1 -> press round 2
  assert.equal(nextBlockPreview(s)?.label, 'Core', 'last step of the last round');
  s = next(s, T0).state; // -> the standalone rest
  assert.equal(currentStep(s)!.id, 'gap');
  assert.equal(nextBlockPreview(s)?.label, 'Core');
});

test('target suggestions: only changed steps, last round wins, consistency flags the default', async () => {
  const { targetSuggestions, sessionUploadOf } = await import('../src/player.ts');
  let s = fresh();
  s = next(s, T0).state; // press round 1 as planned (10 × 8)
  s = next(s, T0 + 1000).state; // rest
  s = next(s, T0 + 2000).state; // press round 2
  s = adjustLog(s, 2, { actualReps: 9 }); // round 2: 9 reps
  let sug = targetSuggestions(s);
  assert.equal(sug.length, 1);
  assert.deepEqual(sug[0]!.suggested, { reps: 9, weight: 8, durationS: null });
  assert.equal(sug[0]!.consistent, false, 'only round 2 differed');
  s = adjustLog(s, 0, { actualReps: 9 });
  sug = targetSuggestions(s);
  assert.equal(sug[0]!.consistent, true);

  const up = sessionUploadOf({ ...s, finishedAt: T0 + 5000 });
  assert.equal(up.logs.length, 2);
  assert.equal(up.status, 'ended_early', 'the plank was never done');
  assert.equal(up.workoutName, 'Push');
});

test('no suggestions when everything went to plan', async () => {
  const { targetSuggestions } = await import('../src/player.ts');
  let s = fresh();
  for (let i = 0; i < 4; i++) s = next(s, T0 + i * 1000).state; // up to the 20 s plank
  s = next(s, T0 + 3000 + 20_000).state; // plank held for the full 20 s
  assert.equal(s.phase, 'finished');
  assert.deepEqual(targetSuggestions(s), []);
});

test('going over the plan in any round suggests the highest reps and weight for all rounds', async () => {
  const { targetSuggestions } = await import('../src/player.ts');
  let s = fresh();
  s = next(s, T0).state; // press round 1
  s = adjustLog(s, 0, { actualReps: 12, actualWeight: 10 }); // over the plan (10 × 8)
  s = next(s, T0 + 1000).state; // rest
  s = next(s, T0 + 2000).state; // press round 2
  s = adjustLog(s, 2, { actualReps: 9, actualWeight: 8 }); // last round fell short
  const sug = targetSuggestions(s);
  assert.deepEqual(sug[0]!.suggested, { reps: 12, weight: 10, durationS: null });
});

test('timed exercises are never suggested, even when ended early', async () => {
  const { targetSuggestions } = await import('../src/player.ts');
  let s = fresh();
  for (let i = 0; i < 4; i++) s = next(s, T0 + i * 1000).state;
  s = next(s, T0 + 3000 + 5000).state; // plank skipped after 5 s
  assert.equal(s.logs[4]!.actualDurationS, 5);
  assert.deepEqual(targetSuggestions(s).filter((x) => x.exerciseId === 'e-plank'), []);
});

test('redoing a skipped timed exercise counts the new time, not the shortened one', () => {
  const two: WorkoutItem[] = [
    ex('plank', 'e-plank', { targetType: 'timed', targetReps: null, targetDurationS: 20, targetWeight: null }),
    ex('press', 'e-press'),
  ];
  let s = start(createPlayer({ id: 's', userId: 'u', workoutId: 'w', workoutName: 'Two', icon: '', items: two, exercises, now: T0 - 5000 }), T0);
  s = next(s, T0 + 5000).state; // plank skipped after 5 s
  assert.equal(s.logs[0]!.actualDurationS, 5);
  s = back(s, T0 + 6000); // do it again
  s = next(s, T0 + 6000 + 20_000).state; // held the full 20 s
  assert.equal(s.logs[0]!.actualDurationS, 20);
});
