import { Component } from 'react';
import type { ReactNode } from 'react';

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
