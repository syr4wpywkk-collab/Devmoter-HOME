/**
 * React Island Lifecycle Spike (Issue #178 / #179)
 *
 * NOTE: This is a standalone technical spike for gradual React migration.
 * It is NOT wired into modules/fast/src/app-shell.ts or production bundles.
 *
 * Accepts injectable `createRoot` and `createElement` (matching React 19
 * `react-dom/client` and `react`) so lifecycle behavior can be verified
 * in Node without requiring a pre-installed `node_modules` tree.
 */

/**
 * Create a lifecycle host for mounting, updating, and unmounting a React island
 * inside an existing Vanilla TS/DOM container.
 * @param {{
 *   createRoot?: (container: any) => { render: (node: any) => void, unmount: () => void },
 *   createElement?: (component: any, props: any) => any,
 *   onError?: (err: unknown) => void,
 * }} [options]
 */
export function createReactIslandHost(options = {}) {
  const createRootFn = typeof options.createRoot === 'function' ? options.createRoot : null;
  const createElementFn =
    typeof options.createElement === 'function'
      ? options.createElement
      : (Component, props) => ({ type: Component, props });
  const onError = typeof options.onError === 'function' ? options.onError : null;

  let root = null;
  let currentComponent = null;
  let currentContainer = null;
  let mounted = false;

  function reportError(err) {
    if (onError) {
      onError(err);
      return false;
    }
    throw err;
  }

  function unmount() {
    if (!mounted || !root) {
      return false;
    }
    try {
      root.unmount();
    } catch (err) {
      if (onError) {
        onError(err);
      }
    } finally {
      root = null;
      currentComponent = null;
      currentContainer = null;
      mounted = false;
    }
    return true;
  }

  function mount(container, Component, props = {}) {
    if (!container || typeof container !== 'object' || container.nodeType !== 1) {
      return reportError(new Error('Valid DOM element container is required'));
    }
    if (typeof Component !== 'function') {
      return reportError(new Error('Valid React component is required'));
    }
    if (!createRootFn) {
      return reportError(new Error('createRoot adapter is required'));
    }

    if (mounted) {
      unmount();
    }

    root = createRootFn(container);
    currentComponent = Component;
    currentContainer = container;
    mounted = true;
    root.render(createElementFn(Component, props));
    return true;
  }

  function update(nextProps = {}) {
    if (!mounted || !root || !currentComponent) {
      return false;
    }
    root.render(createElementFn(currentComponent, nextProps));
    return true;
  }

  function getState() {
    return {
      mounted,
      hasContainer: Boolean(currentContainer),
    };
  }

  return {
    mount,
    update,
    unmount,
    getState,
  };
}
