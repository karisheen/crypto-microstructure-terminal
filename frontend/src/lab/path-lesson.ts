// Authored local exercises only. These observations never enter the market Series or replay clock.
export interface LessonObservation {
  books: readonly { ms: number; bid: number; size: number; ask: number; askSize: number }[];
  sells: readonly { ms: number; price: number; size: number }[];
}

type Book = LessonObservation['books'][number];
const book = (ms: number, bid: number, size: number, ask = 102, askSize = 10): Book =>
  ({ ms, bid, size, ask, askSize });

const SIZE_PATHS: readonly [LessonObservation, LessonObservation] = [
  { books: [book(0, 100, 10), book(2001, 100, 2), book(3000, 100, 10), book(4000, 100, 10)],
    sells: [{ ms: 2000, price: 100, size: 8 }] },
  { books: [book(0, 100, 10), book(1999, 100, 18), book(2001, 100, 10), book(4000, 100, 10)],
    sells: [{ ms: 2000, price: 100, size: 8 }] },
];

// A separate matched pair: the same endpoints do not identify the sequence of
// best-quote OFI events. The second trace crosses back over the original best.
const QUOTE_PATHS: readonly [LessonObservation, LessonObservation] = [
  { books: [book(0, 100, 10), book(1000, 100, 10), book(2000, 100, 10), book(3000, 100, 10), book(4000, 100, 10)], sells: [] },
  { books: [book(0, 100, 10), book(1000, 99, 7), book(2000, 101, 4), book(3000, 100, 10), book(4000, 100, 10)], sells: [] },
];

function project(paths: readonly [LessonObservation, LessonObservation]): readonly [LessonObservation, LessonObservation] {
  const endpoints = (path: LessonObservation): LessonObservation =>
    ({ books: [path.books[0]!, path.books[path.books.length - 1]!], sells: path.sells });
  return [endpoints(paths[0]), endpoints(paths[1])];
}

export function lessonPaths(samplesOnly: boolean): readonly [LessonObservation, LessonObservation] {
  return samplesOnly ? project(SIZE_PATHS) : SIZE_PATHS;
}

export function lessonQuotePaths(samplesOnly: boolean): readonly [LessonObservation, LessonObservation] {
  return samplesOnly ? project(QUOTE_PATHS) : QUOTE_PATHS;
}

export function lessonTime(ms: number): string { return `+${(ms / 1000).toFixed(3)}s`; }

// Only observed fields are inputs: neither path index, exercise name nor omitted updates
// can alter this explanation. In particular identical projected inputs yield identical text.
export function explainPath(path: LessonObservation): string {
  const updates = path.books.slice(1, -1);
  if (!updates.length) return 'No intermediate book observed; the path between samples is unresolved.';
  const observations = updates.map(point => {
    const relation = path.sells.length && path.sells.every(sell => point.ms < sell.ms)
      ? ' before observed sale'
      : path.sells.length && path.sells.every(sell => point.ms > sell.ms)
        ? ' after observed sale'
        : '';
    return `${point.bid} × ${point.size}${relation}`;
  });
  return `Intermediate bid observed: ${observations.join(' → ')}. Intervening actions and participants unknown.`;
}

// The caller must explicitly establish that this is an authored, complete and
// ordered sequence of best-quote updates. Never apply this to sampled real books.
// Return the ordered increments, not an endpoint-derived proxy.
export function authoredOrderedOfi(path: LessonObservation, completeOrderedUpdates: boolean): readonly number[] | null {
  if (!completeOrderedUpdates || path.books.length < 2) return null;
  const result: number[] = [];
  for (let index = 0; index < path.books.length; index++) {
    const current = path.books[index]!;
    if (![current.ms, current.bid, current.size, current.ask, current.askSize].every(Number.isSafeInteger)
      || current.bid <= 0 || current.bid >= current.ask || current.size < 0 || current.askSize < 0) return null;
    if (index === 0) continue;
    const prior = path.books[index - 1]!;
    if (current.ms <= prior.ms) return null;
    const bid = current.bid > prior.bid ? current.size : current.bid < prior.bid ? -prior.size : current.size - prior.size;
    const ask = current.ask < prior.ask ? -current.askSize : current.ask > prior.ask ? prior.askSize : prior.askSize - current.askSize;
    result.push(bid + ask);
  }
  return result;
}
