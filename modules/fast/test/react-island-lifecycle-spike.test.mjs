import test from 'node:test';
import assert from 'node:assert/strict';
import { createReactIslandHost } from '../src/react/island-lifecycle-spike.mjs';

function createMockContainer() {
  return {
    nodeType: 1,
    textContent: '',
  };
}

function createMockRoot(container) {
  return {
    render(vnode) {
      const output = vnode.type(vnode.props);
      container.textContent = typeof output === 'string' ? output : String(output?.text ?? '');
    },
    unmount() {
      container.textContent = '';
    },
  };
}

function SampleIsland({ label, count }) {
  return `${label}:${count}`;
}

test('react island host mounts, updates, and unmounts cleanly', () => {
  const container = createMockContainer();
  const host = createReactIslandHost({ createRoot: createMockRoot });

  assert.deepEqual(host.getState(), { mounted: false, hasContainer: false });

  const mounted = host.mount(container, SampleIsland, { label: 'init', count: 1 });
  assert.equal(mounted, true);
  assert.deepEqual(host.getState(), { mounted: true, hasContainer: true });
  assert.equal(container.textContent, 'init:1');

  const updated = host.update({ label: 'next', count: 2 });
  assert.equal(updated, true);
  assert.equal(container.textContent, 'next:2');

  const unmounted = host.unmount();
  assert.equal(unmounted, true);
  assert.deepEqual(host.getState(), { mounted: false, hasContainer: false });
  assert.equal(container.textContent, '');
  assert.equal(host.update({ label: 'after', count: 3 }), false);
  assert.equal(host.unmount(), false);
});

test('react island host handles invalid container via onError without crashing', () => {
  const errors = [];
  const host = createReactIslandHost({
    createRoot: createMockRoot,
    onError: (err) => errors.push(err),
  });

  const ok = host.mount(null, SampleIsland, {});
  assert.equal(ok, false);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /Valid DOM element container/);
});
