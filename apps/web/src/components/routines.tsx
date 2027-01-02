import { useMemo } from 'react';
import { Link } from 'react-router';
import { type Routine, type RoutineEntry, type RoutineRun, type RoutineStatus, WEEKDAYS, dayPosition, routineStatus, startOfWeek, weekOrder, weekdayOf } from '@setryx/shared';
import { useMe } from '../session.ts';
import { useRoutines } from '../data.ts';
import { pendingRuns, useOutbox } from '../sync/outbox.ts';

export const MODE_LABEL: Record<Routine['mode'], string> = { repeat: 'Repeats', once: 'Once through', weekly: 'Weekly' };

export type RoutineWithStatus = { routine: Routine; runs: RoutineRun[]; status: RoutineStatus; weekStart: number };

/** Every routine with what's due, counting sessions still waiting to upload. */
export function useRoutineStatuses(userId: string, weekStartOverride?: number) {
  const q = useRoutines();
  const me = useMe();
  const weekStart = weekStartOverride ?? me.data?.settings.weekStart ?? 0;
  const outbox = useOutbox(userId);
  const list = useMemo((): RoutineWithStatus[] => {
    const extra = pendingRuns(outbox);
    const now = new Date();
    return (q.data ?? []).map((routine) => {
      const runs = [...routine.runs, ...extra.filter((x) => x.routineId === routine.id && !routine.runs.some((r) => r.entryId === x.entryId && r.startedAt === x.startedAt))];
      return { routine, runs, status: routineStatus(routine, runs, now, weekStart), weekStart };
    });
  }, [q.data, outbox, weekStart]);
  return { query: q, list };
}

export const playUrl = (routineId: string, e: RoutineEntry) => `/play/${e.workoutId}?routine=${routineId}&entry=${e.id}`;

const dayFmt = new Intl.DateTimeFormat(undefined, { weekday: 'long' });
function ago(iso: string): string {
  const d = new Date(iso);
  const days = Math.round((startOfDay(new Date()) - startOfDay(d)) / 86_400_000);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 7) return dayFmt.format(d);
  return `${days} days ago`;
}
const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

/**
 * The routine as a strip: the rotation in order (done, next, to come), or the
 * week Monday to Sunday (done, today, missed, planned).
 */
export function RoutineStrip({ routine, runs, status, weekStart }: RoutineWithStatus) {
  const entries = routine.entries.filter((e) => e.workoutName != null);
  if (routine.mode === 'weekly') {
    const weekBegins = startOfWeek(new Date(), weekStart).getTime();
    const today = weekdayOf(new Date());
    const doneIds = new Set(runs.filter((r) => Date.parse(r.startedAt) >= weekBegins).map((r) => r.entryId));
    return (
      <ol className="week-strip" aria-label="This week">
        {weekOrder(weekStart).map((day) => {
          const name = WEEKDAYS[day]!;
          const list = entries.filter((e) => e.weekday === day);
          const done = list.length > 0 && list.every((e) => doneIds.has(e.id));
          const missed = dayPosition(day, weekStart) < dayPosition(today, weekStart) && list.some((e) => !doneIds.has(e.id));
          const cls = ['day', list.length ? 'planned' : '', done ? 'done' : '', missed ? 'missed' : '', day === today ? 'today' : ''].filter(Boolean).join(' ');
          const what = list.length ? `${list.map((e) => e.workoutName).join(', ')}${done ? ', done' : missed ? ', missed' : ''}` : 'rest day';
          return (
            <li key={name} className={cls} title={`${name}: ${what}`} aria-label={`${name}: ${what}`}>
              <span>{name[0]}</span>
            </li>
          );
        })}
      </ol>
    );
  }
  const nextPos = status.kind === 'next' ? status.position - 1 : status.kind === 'complete' ? entries.length : 0;
  // In a repeating routine, a fresh lap starts once the last one is done.
  const lapStarted = runs.length > 0;
  return (
    <ol className="rot-strip" aria-label="Order">
      {entries.map((e, i) => {
        const done = lapStarted && i < nextPos;
        const next = status.kind === 'next' && i === nextPos;
        return (
          <li key={e.id} className={done ? 'done' : next ? 'next' : ''} aria-current={next ? 'step' : undefined}>
            <span className="t">{e.workoutName}</span>
          </li>
        );
      })}
    </ol>
  );
}

/** Today's "Up next" for one active routine. */
export function UpNextCard({ item, onRestart, restarting, offerMissed }: { item: RoutineWithStatus; onRestart: () => void; restarting: boolean; offerMissed: boolean }) {
  const { routine, status } = item;
  const head = (
    <div className="upnext-head">
      <Link to={`/routines/${routine.id}`} className="upnext-routine">{routine.name}</Link>
      <span className="upnext-mode">{MODE_LABEL[routine.mode]}</span>
    </div>
  );

  if (status.kind === 'empty') return null;

  if (status.kind === 'complete') {
    return (
      <article className="upnext done">
        {head}
        <h2 className="upnext-title">Routine complete</h2>
        <p className="upnext-meta">You finished the last workout {ago(status.finishedAt)}.</p>
        <RoutineStrip {...item} />
        <div className="upnext-actions">
          <button className="btn btn-sm" type="button" onClick={onRestart} disabled={restarting}>Start it again</button>
        </div>
      </article>
    );
  }

  if (status.kind === 'next') {
    const e = status.entry;
    return (
      <article className="upnext">
        {head}
        <RoutineStrip {...item} />
        <ul className="pick">
          <PickRow today to={playUrl(routine.id, e)} entry={e} day="Next"
            note={`Workout ${status.position} of ${status.total}${status.lastDoneAt ? `, last one ${ago(status.lastDoneAt)}` : ''}`} />
        </ul>
      </article>
    );
  }

  // Weekly
  const todo = status.today.filter((t) => !t.doneAt).map((t) => t.entry);
  // Newest first: today's, then the missed ones from the most recent back.
  const missed = [...status.missed].reverse();
  const offered = offerMissed ? missed : [];
  return (
    <article className="upnext">
      {head}
      {status.today.length === 0 && offered.length === 0 && (
        <>
          <h2 className="upnext-title">Rest day</h2>
          {status.upcoming && (
            <p className="upnext-meta">
              Next: {status.upcoming.entries.map((e) => e.workoutName).join(', ')} on {WEEKDAYS[status.upcoming.weekday]}.
            </p>
          )}
        </>
      )}
      {status.today.length > 0 && todo.length === 0 && offered.length === 0 && (
        <>
          <h2 className="upnext-title">Done for today</h2>
          <p className="upnext-meta">{status.today.map((t) => t.entry.workoutName).join(', ')} done.</p>
        </>
      )}
      <RoutineStrip {...item} />
      {todo.length + offered.length > 0 && (
        <ul className="pick" aria-label="Choose a workout to start">
          {todo.map((e) => <PickRow key={e.id} today to={playUrl(routine.id, e)} entry={e} day="Today" note="Today’s workout" />)}
          {offered.map((e) => (
            <PickRow key={e.id} to={playUrl(routine.id, e)} entry={e} day={WEEKDAYS[e.weekday!]!.slice(0, 3)} note={`Missed ${WEEKDAYS[e.weekday!]}`} />
          ))}
        </ul>
      )}
      {!offerMissed && missed.length > 0 && (
        <p className="upnext-meta">{missed.map((e) => `Missed ${WEEKDAYS[e.weekday!]}: ${e.workoutName}`).join('. ')}</p>
      )}
    </article>
  );
}

/** One workout that can be started now: the day it belongs to, its name, and the whole row as the button. */
function PickRow({ to, entry, day, note, today }: { to: string; entry: RoutineEntry; day: string; note: string; today?: boolean }) {
  return (
    <li>
      <Link className={today ? 'pick-start today' : 'pick-start'} to={to}>
        <span className="pick-day">{day}</span>
        <span className="pick-name">
          <b>{entry.icon && <span aria-hidden>{entry.icon} </span>}{entry.workoutName}</b>
          <span>{note}</span>
        </span>
        <svg viewBox="0 0 24 24" aria-hidden><path d="M8 5l11 7-11 7z" /></svg>
      </Link>
    </li>
  );
}

/** A weekly routine steps off Today once you've trained, unless today has a second workout still waiting. */
export function settledForToday(status: RoutineStatus): boolean {
  if (status.kind !== 'week' || !status.doneToday) return false;
  return !(status.today.length > 1 && status.today.some((t) => !t.doneAt));
}
