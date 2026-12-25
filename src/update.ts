import { check, type Update } from "@tauri-apps/plugin-updater";
import { restartApp } from "./api";

// A throttled link or a stalled tunnel keeps the connection open and sends nothing, so neither call
// may wait forever. The download has no total limit: slow but moving is fine.
const CHECK_TIMEOUT_MS = 30_000;
const DOWNLOAD_STALL_MS = 60_000;

export interface UpdateInfo {
  version: string;
  body: string | null;
}

let pending: Update | null = null;
// Set once a download starts. From then on `pending` is the handle being (or already) written to
// disk, and `installAndRelaunch` must install exactly that one — a newer release found by a later
// check waits for the next launch (audit A12).
let committed = false;

/** Returns update info if a newer version is available, null otherwise. */
export async function checkForUpdate(): Promise<UpdateInfo | null> {
  try {
    const update = await check({ timeout: CHECK_TIMEOUT_MS });
    if (!update?.available) return null;
    if (!committed && pending?.version !== update.version) pending = update;
    return { version: update.version, body: update.body ?? null };
  } catch (e) {
    if (String(e).toLowerCase().includes("your app is up to date")) return null;
    throw e;
  }
}

/** Downloads the update. Calls onProgress with 0-100. Rejects when it fails or stops moving. */
export async function downloadUpdate(
  onProgress: (pct: number) => void,
): Promise<void> {
  if (!pending) throw new Error("no pending update");
  let total = 0;
  let received = 0;
  committed = true;
  // The plugin can't cancel a download, so a stalled one is abandoned: whatever it still sends or
  // resolves to is ignored.
  let abandoned = false;
  let stall: number | undefined;
  let giveUp = () => {};
  const stalled = new Promise<never>((_, reject) => {
    giveUp = () => {
      abandoned = true;
      reject(new Error("The download stalled. Try again."));
    };
  });
  const watch = () => {
    window.clearTimeout(stall);
    stall = window.setTimeout(giveUp, DOWNLOAD_STALL_MS);
  };
  watch();
  try {
    const download = pending.download((event) => {
      if (abandoned) return;
      watch();
      if (event.event === "Started") {
        total = event.data.contentLength ?? 0;
        onProgress(0);
      } else if (event.event === "Progress") {
        received += event.data.chunkLength;
        onProgress(total > 0 ? Math.min(99, Math.round((received / total) * 100)) : 0);
      } else if (event.event === "Finished") {
        onProgress(100);
      }
    });
    await Promise.race([download, stalled]);
  } catch (e) {
    committed = false; // nothing usable on disk — a newer release may replace it again
    throw e;
  } finally {
    window.clearTimeout(stall);
  }
}

// The handle already installed on disk (auto-update): relaunching it is all that's left.
let installed: Update | null = null;

/**
 * Installs the downloaded update without relaunching: it runs from the next launch. On macOS the
 * plugin swaps the app bundle in place and the running process carries on.
 * shortcut: on Windows the plugin's install runs the installer and exits the app, so this would
 * quit it mid-session; install on quit there instead when Windows ships.
 */
export async function installUpdate(): Promise<void> {
  if (!pending) throw new Error("no downloaded update");
  await pending.install();
  installed = pending;
}

/** Installs the downloaded update (unless already installed) and relaunches the app. */
export async function installAndRelaunch(): Promise<void> {
  // Changelog is shown on next boot via take_new_changelog (version-change detection),
  // so nothing to persist here.
  if (installed !== pending) await installUpdate();
  await restartApp();
}
