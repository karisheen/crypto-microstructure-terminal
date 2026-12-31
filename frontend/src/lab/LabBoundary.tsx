import { Component, lazy, Suspense, useDeferredValue } from 'react';
import type { ComponentType, ReactNode } from 'react';

// One readiness bit per lazy import, never per market or evidence object.
// Commit a dismissible shell during the cold import. Once React has the code,
// remount immediately without a loading frame. Never defer market props.
export function lazyLabPanel<P extends object>(load: () => Promise<ComponentType<P>>) {
  let loaded = false;
  const Panel = lazy(async () => {
    const component = await load();
    loaded = true;
    return { default: component };
  });
  function Boundary({ children, fallback }: { children: ReactNode; fallback: ReactNode }) {
    const ready = useDeferredValue(true, loaded);
    return <Suspense fallback={fallback}>{ready ? children : fallback}</Suspense>;
  }
  return { Panel, Boundary };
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
