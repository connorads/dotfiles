import { useState } from 'react';
import { FixtureContextInspector } from '../view';
import { ContextInspectorPreview } from './preview';
import { previewFixtures, type PreviewFixture } from './preview-fixtures';

/** The popup and the side panel over synthetic data, for checking both inside BB's own theme. */
export function FixturePage() {
  const [fixture, setFixture] = useState<PreviewFixture>('claude');
  return <div className="cx-fixtures">
    <section aria-label="Popup"><FixtureContextInspector /></section>
    <section aria-label="Side panel">
      <label>Side panel <select value={fixture} onChange={event => { const next = previewFixtures.find(name => name === event.target.value); if (next) setFixture(next); }}>
        {previewFixtures.map(name => <option key={name}>{name}</option>)}</select></label>
      <ContextInspectorPreview fixture={fixture} />
    </section>
  </div>;
}
