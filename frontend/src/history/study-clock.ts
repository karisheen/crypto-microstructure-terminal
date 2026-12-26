export interface StudyClock {
  atMs: number;
  fractionMs: number;
  startedAt: number;
  speed: number;
}

// Browser-local monotonic timestamps only; a new anchor also resets explicit seeks.
export function createStudyClock(atMs: number, now: number, speed: number): StudyClock {
  return { atMs, fractionMs: 0, startedAt: now, speed };
}

function elapsed(clock: StudyClock, now: number): number {
  return clock.fractionMs + Math.max(0, now - clock.startedAt) * clock.speed;
}

export function studyClockAt(clock: StudyClock, now: number, endMs: number): number {
  // Floor the offset before adding the epoch: rounding must never reveal a future sample.
  return Math.min(endMs, clock.atMs + Math.floor(elapsed(clock, now)));
}

export function studyClockFrame(clock: StudyClock, now: number, currentMs: number, endMs: number): number {
  const next = studyClockAt(clock, now, endMs);
  // Gate paints, not elapsed time; a terminal partial interval must still finish.
  return next > currentMs && (next - currentMs >= 50 || next === endMs) ? next : currentMs;
}

// Pause/resume and speed changes preserve both unpainted time and fractional milliseconds.
export function rebaseStudyClock(clock: StudyClock, now: number, speed: number, endMs: number): StudyClock {
  const progress = elapsed(clock, now);
  const whole = Math.floor(progress);
  const atMs = Math.min(endMs, clock.atMs + whole);
  return {
    atMs,
    fractionMs: atMs === endMs ? 0 : progress - whole,
    startedAt: Math.max(clock.startedAt, now),
    speed,
  };
}
