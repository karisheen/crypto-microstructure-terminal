const panes = '.tape-list-scroll, .tape-detail-evidence';
const scrollers = `${panes}, .lab-tape-body, .flow-lab-main, .flow-lab-charts, .flow-lab-workspace, .flow-lab`;

// Work from the row outwards. The workspace can show only part of the plot,
// even when the plot itself has scrolled the entire row into view.
export function revealTape(target: HTMLElement, action: 'selection' | 'focus' | 'recover', control?: HTMLElement | null, through?: HTMLElement | null) {
  const pane = target.closest<HTMLElement>(panes);
  const independent = pane && getComputedStyle(pane).overflowY !== 'visible';
  // Filter edits and updates from the other pane must not scroll a shared sheet.
  if (action === 'selection' && !independent) {
    if (target !== document.activeElement) return;
    action = 'focus';
  }

  const header = independent ? pane.querySelector('.tape-columns, .tape-detail-grid-heading')
    : target.closest('.tape-detail')?.querySelector('.tape-detail-header');
  const inset = header && !header.contains(target) && getComputedStyle(header).position === 'sticky'
    ? header.getBoundingClientRect().height : 0;
  let { top, bottom } = target.getBoundingClientRect();
  top -= inset;
  let owner = target.parentElement?.closest<HTMLElement>(scrollers);
  while (owner) {
    const height = owner.clientHeight;
    if (owner.scrollHeight > height && getComputedStyle(owner).overflowY !== 'visible') {
      const bounds = owner.getBoundingClientRect();
      const start = bounds.top + owner.clientTop;
      const end = Math.min(bounds.bottom, start + height);
      let first = top;
      let last = Math.min(through && owner === pane ? through.getBoundingClientRect().bottom : bottom, top + end - start);
      if (control && owner.contains(control)) {
        const button = control.getBoundingClientRect();
        if (Math.max(last, button.bottom) - Math.min(first, button.top - inset) <= end - start) {
          first = Math.min(first, button.top - inset);
          last = Math.max(last, button.bottom);
        } else control = null;
      }
      const delta = first < start ? Math.floor(first - start) : last > end ? Math.ceil(last - end) : 0;
      if (delta) {
        const before = owner.scrollTop;
        owner.scrollTop = before + delta;
        const moved = owner.scrollTop - before;
        top -= moved;
        bottom -= moved;
      }
    }
    if (action === 'selection' || owner.matches('.flow-lab')) break;
    owner = owner.parentElement?.closest<HTMLElement>(scrollers);
  }
  if (action === 'recover') (control ?? target).focus({ preventScroll: true });
}

// Keyboard focus is revealed by the panel's focus handler. A shortcut may
// also revisit the focused row or be invoked with the pointer.
export function focusTape(target: HTMLElement) {
  if (target !== document.activeElement) {
    target.focus({ preventScroll: true });
    if (target.matches(':focus-visible')) return;
  }
  revealTape(target, 'focus');
}
