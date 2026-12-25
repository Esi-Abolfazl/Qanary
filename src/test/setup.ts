import "@testing-library/jest-dom/vitest";
import { vi, afterEach } from "vitest";
import { cleanup } from "@testing-library/react";

// RTL auto-cleanup (vitest doesn't inject afterEach the same way jest does)
afterEach(cleanup);

// Node ≥25 ships its own global `localStorage`, which shadows jsdom's and has no methods unless
// Node runs with --localstorage-file. Restore jsdom's (vitest exposes the instance as `jsdom`).
if (typeof globalThis.localStorage?.getItem !== "function") {
  const { jsdom } = globalThis as unknown as { jsdom: { window: Window } };
  Object.defineProperty(globalThis, "localStorage", {
    value: jsdom.window.localStorage,
    configurable: true,
  });
}

// jsdom has no modal dialogs. The stand-in covers what Dialog.tsx relies on: open and closed, Escape
// as a `cancel` event on the top dialog unless a key handler took it, and the focus going back.
// The focus trap and the inert page behind are the browser's own; e2e runs against those.
if (!HTMLDialogElement.prototype.showModal) {
  const stack: { dialog: HTMLDialogElement; opener: Element | null }[] = [];
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !e.defaultPrevented)
      stack[stack.length - 1]?.dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
  });
  HTMLDialogElement.prototype.showModal = function () {
    stack.push({ dialog: this, opener: document.activeElement });
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    const i = stack.findIndex((d) => d.dialog === this);
    if (i < 0) return;
    this.open = false;
    const [{ opener }] = stack.splice(i, 1);
    if (opener instanceof HTMLElement) opener.focus();
  };
}

// Global mocks for Tauri runtime APIs — not available in jsdom
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue(null) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));
vi.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: vi.fn().mockResolvedValue(true),
  requestPermission: vi.fn().mockResolvedValue("granted"),
  sendNotification: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-autostart", () => ({
  enable: vi.fn().mockResolvedValue(undefined),
  disable: vi.fn().mockResolvedValue(undefined),
  isEnabled: vi.fn().mockResolvedValue(false),
}));
vi.mock("@tauri-apps/plugin-updater", () => ({
  check: vi.fn().mockResolvedValue(null),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  save: vi.fn().mockResolvedValue(null),   // simulates user cancelling file picker
  open: vi.fn().mockResolvedValue(null),
}));
