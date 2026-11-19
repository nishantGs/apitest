import type { OnboardingState } from '@shared/ipc';

interface Props {
  state: OnboardingState;
  onDismiss: () => void;
  onRunner: () => void;
}

/**
 * First-run checklist, shown where the request editor goes until every step is
 * done or it is dismissed. Steps tick themselves off as the user does them.
 */
export function GettingStarted({ state, onDismiss, onRunner }: Props) {
  const steps: { key: keyof OnboardingState; title: string; how: React.ReactNode }[] = [
    { key: 'environment', title: 'Pick an environment', how: <>The menu at the top right. Environments hold values like <code>{'{{baseUrl}}'}</code>.</> },
    { key: 'sent', title: 'Send a request', how: <>Open one in the sidebar and press <kbd>Ctrl+Enter</kbd>. Its checks are on the Tests tab.</> },
    { key: 'saved', title: 'Save a change', how: <>Edit a request and press <kbd>Ctrl+S</kbd>. Each request is a YAML file you can commit to git.</> },
    {
      key: 'ran',
      title: 'Run the collection',
      how: (
        <>
          Every request in order, with a report.{' '}
          <button className="link-btn" onClick={onRunner}>
            Open the Runner
          </button>
        </>
      ),
    },
  ];
  const done = steps.filter((s) => state[s.key]).length;
  if (done === steps.length) return null;

  return (
    <section className="getting-started" aria-label="Getting started">
      <header>
        <b>Getting started</b>
        <span className="muted">
          {done} of {steps.length} done
        </span>
        <span className="spacer" />
        <button className="icon-btn" aria-label="Hide getting started" title="Hide" onClick={onDismiss}>
          ×
        </button>
      </header>
      <ol>
        {steps.map((s) => (
          <li key={s.key} className={state[s.key] ? 'done' : ''}>
            <span className="step-mark">{state[s.key] ? '✓' : ''}</span>
            <div>
              <div className="step-title">{s.title}</div>
              <div className="step-how">{s.how}</div>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}
