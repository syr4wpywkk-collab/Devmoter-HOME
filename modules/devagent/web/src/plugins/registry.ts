/**
 * Dashboard Plugin SDK + Registry
 *
 * Exposes React, UI components, hooks, and utilities on the window so
 * that plugin bundles can use them without bundling their own copies.
 *
 * Plugins call window.__HERMES_PLUGINS__.register(name, Component)
 * to register their tab component.
 */

import type { ComponentType } from "react";
import { clearPluginSlots, registerSlot } from "./slots";

// ---------------------------------------------------------------------------
// Plugin registry — plugins call register() to add their component.
// ---------------------------------------------------------------------------

type RegistryListener = () => void;

const _registered: Map<string, ComponentType> = new Map();
const _loadErrors: Map<string, string> = new Map();
const _listeners: Set<RegistryListener> = new Set();

function _notify() {
  for (const fn of _listeners) {
    try { fn(); } catch { /* ignore */ }
  }
}

/** Re-run registry subscribers (e.g. after a plugin script onload, or dev HMR re-inject). */
export function notifyPluginRegistry() {
  _notify();
}

let _profile = "";

/**
 * Select the management profile whose plugin bundles the dashboard shows
 * (PLG-3). Selecting another one forgets every component, load error and slot
 * the previous profile's bundles registered; subscribers hear of it on the
 * next microtask, never during the render that switched.
 */
export function selectPluginProfile(profile: string): void {
  if (profile === _profile) return;
  _profile = profile;
  _registered.clear();
  _loadErrors.clear();
  clearPluginSlots();
  queueMicrotask(_notify);
}

export function getPluginProfile(): string {
  return _profile;
}

/** Whether the bundle now running was loaded for a profile no longer selected. */
function _fromOtherProfile(): boolean {
  const script = typeof document === "undefined" ? null : document.currentScript;
  const owner = script?.getAttribute("data-hermes-profile");
  return owner != null && owner !== _profile;
}

/** Register a plugin component. Called by plugin JS bundles. */
export function registerPlugin(name: string, component: ComponentType) {
  if (_fromOtherProfile()) return;
  _loadErrors.delete(name);
  _registered.set(name, component);
  _notify();
}

/** Register a plugin-owned shell slot using the same profile ownership rule as tab registration. */
export function registerPluginSlot(plugin: string, slot: Parameters<typeof registerSlot>[1], component: Parameters<typeof registerSlot>[2]) {
  if (!_fromOtherProfile()) registerSlot(plugin, slot, component);
}

/** Get a registered component by plugin name. */
export function getPluginComponent(name: string): ComponentType | undefined {
  return _registered.get(name);
}

export function getPluginLoadError(name: string): string | undefined {
  return _loadErrors.get(name);
}

export function setPluginLoadError(name: string, message: string) {
  _loadErrors.set(name, message);
  _notify();
}

/** Subscribe to registry changes (returns unsubscribe fn). */
export function onPluginRegistered(fn: RegistryListener): () => void {
  _listeners.add(fn);
  return () => _listeners.delete(fn);
}

/** Get current count of registered plugins. */
export function getRegisteredCount(): number {
  return _registered.size;
}

// ---------------------------------------------------------------------------
// Expose SDK + registry on window
// ---------------------------------------------------------------------------

/**
 * Version of the plugin SDK contract (see ``plugins/sdk.d.ts``). Bump the
 * major on any backwards-incompatible change to the exposed surface;
 * additive changes (new optional fields / helpers) don't require a bump.
 * Exposed at runtime as ``window.__HERMES_PLUGIN_SDK__.sdkVersion`` so a
 * plugin (or a future host-side compatibility gate) can read it.
 */
export const SDK_CONTRACT_VERSION = "1.1.0";

// Window globals for the plugin SDK are declared in ``plugins/sdk.d.ts`` —
// the single source of truth for the public contract. The component-heavy SDK
// surface lives in ./sdk so this registry stays in the initial shell chunk.
