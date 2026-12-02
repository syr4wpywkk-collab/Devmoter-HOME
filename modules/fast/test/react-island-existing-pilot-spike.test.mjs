import test from 'node:test';
import assert from 'node:assert/strict';
import { createReactIslandHost } from '../src/react/island-lifecycle-spike.mjs';

function ConfirmationPreviewPilotIsland({ action, target, onApprove, onReject }) {
  return {
    previewText: `${action} -> ${target}`,
    approve: onApprove,
    reject: onReject,
  };
}

test('pilot spike: embeds React island inside Vanilla DOM shell and communicates via callbacks', () => {
  const header = { nodeType: 1, textContent: 'FAST Shell' };
  const slot = { nodeType: 1, innerHTML: '', lastRendered: null };

  const host = createReactIslandHost({
    createRoot: (container) => ({
      render(vnode) {
        const rendered = vnode.type(vnode.props);
        container.lastRendered = rendered;
        container.innerHTML = `<section>${rendered.previewText}</section>`;
      },
      unmount() {
        container.lastRendered = null;
        container.innerHTML = '';
      },
    }),
  });

  const events = [];
  host.mount(slot, ConfirmationPreviewPilotIsland, {
    action: 'git_push',
    target: 'origin/issues/r2-t58',
    onApprove: () => events.push('approved'),
    onReject: () => events.push('rejected'),
  });

  assert.equal(header.textContent, 'FAST Shell');
  assert.equal(slot.lastRendered.previewText, 'git_push -> origin/issues/r2-t58');
  assert.match(slot.innerHTML, /git_push -> origin\/issues\/r2-t58/);

  slot.lastRendered.approve();
  assert.deepEqual(events, ['approved']);

  host.unmount();
  assert.equal(header.textContent, 'FAST Shell');
  assert.equal(slot.innerHTML, '');
});
