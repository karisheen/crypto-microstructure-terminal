import { Component, Suspense, useDeferredValue } from 'react';
import type { ReactNode } from 'react';

// Commit the dismissible shell immediately. Mount the lazy code in the
// background so a fast import needn't wait for Suspense's fallback reveal.
// Defer only this first mount, never the evidence, selection or replay clock.
export function LabSuspense({ children, fallback }: { children: ReactNode; fallback: ReactNode }) {
  const ready = useDeferredValue(true, false);
  return <Suspense fallback={fallback}>{ready ? children : fallback}</Suspense>;
}

export class LabBoundary extends Component<{
  children: ReactNode;
  onDismiss: () => void;
  dismissLabel: string;
  className: string;
}, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return <p className={this.props.className} role="alert">
      Flow Lab is unavailable. The current source and transport are unchanged.{' '}
      <button type="button" autoFocus onClick={this.props.onDismiss}>{this.props.dismissLabel}</button>
    </p>;
  }
}
