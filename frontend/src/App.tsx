import { lazy, Suspense } from 'react';

const ReservoirStudy = lazy(() => import('./history/ReservoirStudy'));
const NativeTerminal = lazy(async () => {
  const [{ default: Terminal }, { NativeProvider }, { NativeControls }, { NativeChartArea }, { NativeTools }] = await Promise.all([
    import('./orderflow/components/Terminal'),
    import('./integration/NativeContext'),
    import('./integration/NativeControls'),
    import('./integration/NativeCharts'),
    import('./integration/NativeTools'),
  ]);
  const native = { NativeControls, NativeChartArea, NativeTools };
  return { default: () => <NativeProvider><Terminal native={native} /></NativeProvider> };
});

export default function App() {
  if (new URLSearchParams(window.location.search).get('study') === 'reservoir') {
    return <Suspense fallback={<p role="status">Opening historical study…</p>}><ReservoirStudy /></Suspense>;
  }
  return <Suspense fallback={<p role="status">Opening terminal…</p>}><NativeTerminal /></Suspense>;
}
