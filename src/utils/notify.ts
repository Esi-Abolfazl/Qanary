import { showBanner } from "../api";

/** Show a banner. Without permission macOS refuses it: the main window and Settings say so
 *  (alertGap.ts), and the sound still plays. */
export async function notify(title: string, body: string): Promise<void> {
  try {
    await showBanner({ title, body });
  } catch (err) {
    console.error("Banner refused:", err);
  }
}
