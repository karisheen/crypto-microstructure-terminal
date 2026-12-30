import { useId, useLayoutEffect, useRef, useState } from 'react';
import { authoredOrderedOfi, explainPath, lessonPaths, lessonQuotePaths, lessonTime } from './path-lesson';
import type { LessonObservation } from './path-lesson';
import './path-lesson.css';

type Exercise = 'size' | 'quote';

function PathRows({ path, times }: { path: LessonObservation; times: readonly number[] }) {
  const opening = path.books[0];
  return <ol className="flow-lesson-observations" aria-label="Dated observations">
    {times.map(ms => {
      const point = path.books.find(book => book.ms === ms);
      const sale = path.sells.find(sell => sell.ms === ms);
      const changed = point && opening && (point.bid !== opening.bid || point.size !== opening.size);
      const delta = point && opening && point.bid === opening.bid ? point.size - opening.size : null;
      return <li key={ms}>
        <time className="flow-lesson-sr-only">{lessonTime(ms)}</time>
        {point
          ? <span className="flow-lesson-quote">
              <span>bid {point.bid} × <strong className={changed ? 'flow-lesson-shift' : undefined}>{point.size}</strong>
                {changed && delta !== null && <span className="flow-lesson-delta" aria-label={`${delta > 0 ? '+' : ''}${delta} lots versus first observed bid size`}>Δ{delta > 0 ? '+' : ''}{delta}</span>}
              </span>
              <span>ask {point.ask} × {point.askSize}</span>
            </span>
          : sale
            ? <span className="flow-lesson-sale-gap" aria-label="Shared sale; no book observation at this time">—</span>
            : <span className="flow-lesson-missing">— not observed</span>}
      </li>;
    })}
  </ol>;
}

export function PathLesson() {
  const [open, setOpen] = useState(false);
  const [samplesOnly, setSamplesOnly] = useState(true);
  const [exercise, setExercise] = useState<Exercise>('size');
  const regionId = useId();
  const expandRef = useRef<HTMLButtonElement>(null);
  const paths = exercise === 'size' ? lessonPaths(samplesOnly) : lessonQuotePaths(samplesOnly);
  const times = [...new Set(paths.flatMap(path => [
    ...path.books.map(point => point.ms),
    ...path.sells.map(point => point.ms),
  ]))].sort((a, b) => a - b);
  useLayoutEffect(() => {
    if (open) expandRef.current?.scrollIntoView({ block: 'start', inline: 'nearest' });
  }, [open]);
  return <section className="flow-path-lesson" aria-label="Synthetic path exercise">
    <button type="button" ref={expandRef} className="flow-lesson-expand" aria-expanded={open} aria-controls={regionId} onClick={() => setOpen(value => !value)}>
      Compare synthetic paths <span aria-hidden="true">{open ? '−' : '+'}</span>
    </button>
    {open && <div id={regionId} role="region" aria-label="Synthetic order book paths" className="flow-lesson-body">
      <p className="flow-lesson-source"><strong>Authored synthetic exercise</strong> · arbitrary price units and lots · local +seconds. Not market data or the current replay clock.</p>
      <div className="flow-lesson-controls" role="group" aria-label="Exercise">
        <button type="button" aria-pressed={exercise === 'size'} onClick={() => { setExercise('size'); setSamplesOnly(true); }}>Size restored</button>
        <button type="button" aria-pressed={exercise === 'quote'} onClick={() => { setExercise('quote'); setSamplesOnly(true); }}>Return to best</button>
      </div>
      <p className="flow-lesson-prompt">{samplesOnly
        ? `These same sampled endpoints${paths[0].sells.length ? ' and sale' : ''} permit different paths. Which book observations would distinguish them?`
        : 'The authored intermediate states distinguish these displayed sequences. What remains unknown about the actions between them?'}
      </p>
      <div className="flow-lesson-controls" role="group" aria-label="Book observation detail">
        <button type="button" aria-pressed={samplesOnly} onClick={() => setSamplesOnly(true)}>Samples only</button>
        <button type="button" aria-pressed={!samplesOnly} onClick={() => setSamplesOnly(false)}>Dense observations</button>
      </div>
      <div className="flow-lesson-pair">
        <div className="flow-lesson-timeline" aria-label="Shared relative time">
          <span className="flow-lesson-heading">Local time</span>
          <ol>{times.map(ms => {
            const sales = paths[0].sells.filter(sell => sell.ms === ms);
            return <li key={ms}><time>{lessonTime(ms)}</time>
              {sales.map((sell, index) => <span className="flow-lesson-sale" aria-label={`Sell ${sell.size} lots at ${sell.price}`} key={index}>Sell {sell.size} @ {sell.price}</span>)}
            </li>;
          })}</ol>
        </div>
        {paths.map((path, index) => {
          const increments = exercise === 'quote' ? authoredOrderedOfi(path, !samplesOnly) : null;
          return <section className="flow-lesson-path" aria-label={`Synthetic trace ${index + 1}`} key={index}>
            <h4>Trace {index + 1} <span>bid · ask</span></h4>
            <PathRows path={path} times={times} />
            <p className="flow-lesson-explanation">{explainPath(path)}</p>
            {increments !== null && <p className="flow-lesson-ofi">Ordered best-quote OFI: {increments.map(value => value > 0 ? `+${value}` : String(value)).join(', ')} lots; sum {increments.reduce((total, value) => total + value, 0)} lots.</p>}
          </section>;
        })}
      </div>
      {exercise === 'quote' && <p className="flow-lesson-method">{samplesOnly
        ? 'Ordered best-quote OFI is unavailable from endpoints alone. Signed trades are not quote OFI.'
        : 'Authored ordered best-quote OFI: bid up +new size, down −old; ask down −new size, up +old; unchanged price bid Δsize and ask −Δsize. All updates supplied here; not traded volume or real-market OFI.'}</p>}
      {exercise === 'size' && <p className="flow-lesson-method">Dated states distinguish displayed sequences, not intervening actions or participants. Endpoints and the sale alone cannot identify a path.</p>}
    </div>}
  </section>;
}
