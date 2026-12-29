import { memo, useId, useLayoutEffect, useMemo, useRef } from 'react';
import type { Instrument, Source, VisualGrid } from '../api';
import type { StudyView } from '../history/study-model';
import { FlowLab } from './FlowLab';
import { nativeSeries, studySeries } from './sources';
import './entry.css';

export const StudyLab = memo(function StudyLab({ view, onSeek }: {
  view: StudyView; onSeek: (ns: bigint) => void;
}) {
  const series = useMemo(() => studySeries(view), [view]);
  return <FlowLab key={series.key} series={series} onSeek={onSeek} />;
});

export const NativeLab = memo(function NativeLab({ view, instrument, source, scope, onClose }: {
  view: VisualGrid; instrument: Instrument; source: Source; scope: string; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const description = useId();
  const series = useMemo(() => nativeSeries(view, instrument, source), [view, instrument, source]);

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const ancestors: HTMLElement[] = [];
    for (let parent = element.parentElement; parent; parent = parent.parentElement) ancestors.push(parent);
    const retired = () => ancestors.some(parent => parent.hidden || parent.inert || parent.getAttribute('aria-hidden') === 'true' ||
      getComputedStyle(parent).display === 'none' || getComputedStyle(parent).visibility === 'hidden');
    if (retired()) { onClose(); return; }
    if (!element.open) element.showModal();
    // A destination/layout may hide its owner without unmounting the chart. Never revive its inspection.
    const observer = new MutationObserver(() => { if (retired()) onClose(); });
    for (const parent of ancestors) observer.observe(parent, { attributes: true, attributeFilter: ['hidden', 'inert', 'aria-hidden', 'class', 'style'] });
    // Removing the dialog releases the top layer without restoring a retired owner's focus.
    // The host restores its trigger after an explicit, still-current dismissal.
    return () => { observer.disconnect(); };
  }, [onClose]);

  return <dialog ref={dialog} className="native-flow-lab" role="dialog" aria-modal="true" tabIndex={-1}
    style={{ overflowY: 'auto' }} aria-label="Flow Lab inspection" aria-describedby={description}
    data-view-id={view.view_id} data-grid-id={view.grid_id} data-generation={view.generation} data-clock-id={view.clock_id}
    data-source-identity={view.time_axis.source_identity} data-scope={scope}
    onKeyDown={event => {
      // Child controls retain their own arrows and shortcuts; none reach the terminal.
      event.stopPropagation();
      if (event.key === 'Escape') { event.preventDefault(); onClose(); return; }
      if (event.key !== 'Tab' || event.ctrlKey || event.metaKey || event.altKey) return;
      const element = event.currentTarget;
      const focusable = Array.from(element.querySelectorAll<HTMLElement>(
        'button,input,select,textarea,a[href],summary,[tabindex],[contenteditable="true"]',
      )).filter(control => control.tabIndex >= 0 && !control.matches(':disabled') &&
        !control.closest('[hidden],[inert],[aria-hidden="true"]') && control.getClientRects().length > 0 &&
        getComputedStyle(control).visibility !== 'hidden');
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const focused = element.ownerDocument.activeElement;
      if (!first || !last) { event.preventDefault(); element.focus(); return; }
      if (event.shiftKey ? focused === first || focused === element : focused === last || focused === element) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    }}
    onCancel={event => { event.preventDefault(); event.stopPropagation(); onClose(); }}>
    <header className="native-flow-lab-header">
      <p id={description}><strong>Frozen inspection only</strong><span>Last painted native grid at open · source continues independently · no clock seeking or execution</span></p>
      <button type="button" autoFocus aria-label="Close Flow Lab" onClick={onClose}>Close Flow Lab</button>
    </header>
    <div className="native-flow-lab-workspace" style={{ minHeight: 420 }}><FlowLab key={series.key} series={series} /></div>
  </dialog>;
});
