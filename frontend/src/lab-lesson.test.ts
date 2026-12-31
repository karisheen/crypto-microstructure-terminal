import { test } from 'node:test';
import assert from 'node:assert/strict';
import { authoredOrderedOfi, explainPath, lessonPaths, lessonQuotePaths } from './lab/path-lesson.ts';

test('return-to-best quote paths have identical endpoint evidence but different ordered OFI updates', () => {
  const [flat, excursion] = lessonQuotePaths(false);
  assert.deepEqual(flat!.books[0], excursion!.books[0]);
  assert.deepEqual(flat!.books.at(-1), excursion!.books.at(-1));
  assert.deepEqual(flat!.sells, excursion!.sells);
  assert.notDeepEqual(flat!.books, excursion!.books);
  assert.deepEqual(authoredOrderedOfi(flat!, true), [0, 0, 0, 0]);
  assert.deepEqual(authoredOrderedOfi(excursion!, true), [-10, 4, -4, 0]);
  assert.equal(authoredOrderedOfi(excursion!, true)!.reduce((sum, value) => sum + value, 0), -10);
  assert.match(explainPath(excursion!), /99 × 7.*101 × 4.*100 × 10/);
  assert.doesNotMatch(explainPath(excursion!), /refill|iceberg|participant action/i);
});

test('four real size samples stay dated; the sparse pair has no hidden intermediate times or account of a path', () => {
  const [lower, higher] = lessonPaths(false);
  assert.equal(lower!.books.length, 4);
  assert.equal(higher!.books.length, 4);
  assert.deepEqual(lower!.books.map(point => [point.ms, point.size]), [[0, 10], [2001, 2], [3000, 10], [4000, 10]]);
  assert.deepEqual(higher!.books.map(point => [point.ms, point.size]), [[0, 10], [1999, 18], [2001, 10], [4000, 10]]);
  assert.equal(lower!.sells[0]!.ms, 2000);
  assert.deepEqual(lower!.sells, higher!.sells);
  assert.match(explainPath(lower!), /100 × 2 after observed sale.*100 × 10 after observed sale/);
  assert.match(explainPath(higher!), /100 × 18 before observed sale.*100 × 10 after observed sale/);
  const [sparseA, sparseB] = lessonPaths(true);
  assert.deepEqual(sparseA, sparseB);
  assert.deepEqual(sparseA!.books.map(point => point.ms), [0, 4000]);
  assert.deepEqual(sparseA!.sells.map(point => point.ms), [2000]);
  assert.equal(explainPath(sparseA!), explainPath(sparseB!));
  assert.doesNotMatch(explainPath(sparseA!), /\+1\.999|\+2\.001|\+3\.000|2 ×|18|refill|iceberg/);
});

test('projected quotes cannot identify ordered events or quote-side OFI from unchanged endpoints', () => {
  const [flat, excursion] = lessonQuotePaths(true);
  assert.deepEqual(flat, excursion);
  assert.equal(explainPath(flat!), explainPath(excursion!));
  assert.match(explainPath(flat!), /path between samples is unresolved/);
  assert.equal(authoredOrderedOfi(flat!, false), null);
  assert.equal(authoredOrderedOfi(excursion!, false), null);
  // The identical sampled path could have come from either full trace.
  assert.deepEqual(flat!.books, [lessonQuotePaths(false)[0].books[0], lessonQuotePaths(false)[0].books.at(-1)]);
});

test('ordered OFI is withheld when authored best-quote ordering or quote validity is not established', () => {
  const [path] = lessonQuotePaths(false);
  assert.equal(authoredOrderedOfi(path!, false), null);
  assert.equal(authoredOrderedOfi({ ...path!, books: [path!.books[0]!, path!.books[0]!] }, true), null);
  assert.equal(authoredOrderedOfi({ ...path!, books: [path!.books[0]!, { ...path!.books[1]!, ask: 99 }] }, true), null);
  const [salePath] = lessonPaths(false);
  assert.equal(authoredOrderedOfi({ ...salePath!, books: [salePath!.books[0]!, { ...salePath!.books[1]!, size: -2 }] }, true), null);
});
