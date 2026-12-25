import { useId, useLayoutEffect, useRef, type ReactNode } from "react";

/**
 * Every dialog in the app: a native modal `<dialog>` that covers the window, with the sheet centred
 * in it. The browser keeps focus inside, makes the page behind inert, closes on Escape and hands
 * focus back to whatever had it. It lives in the top layer, so no list's mask or filter clips it.
 *
 * Focus starts on the `data-autofocus` element, or on the sheet itself. React's `autoFocus` can't do
 * it: it runs before `showModal`, while the dialog is still hidden.
 */
export function Dialog({
  title,
  className = "",
  busy = false,
  onClose,
  children,
}: {
  title: ReactNode;
  className?: string;
  /** A save is running: nothing closes the dialog, or its error would have nowhere to show. */
  busy?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  // A drag that starts in a field and ends outside it sends its click to the overlay.
  const pressedOutside = useRef(false);

  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    (dialog.querySelector<HTMLElement>("[data-autofocus]") ?? sheetRef.current)?.focus();
    return () => dialog.close(); // this, not the unmount, is what returns the focus
  }, []);

  // Saving disables the focused field or button, which would drop the focus out of the dialog. The
  // sheet holds it meanwhile, and a failed save gives it back.
  const lastFocused = useRef<HTMLElement | null>(null);
  const beforeSave = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (busy) {
      beforeSave.current = lastFocused.current;
      sheetRef.current?.focus();
    } else {
      beforeSave.current?.focus();
      beforeSave.current = null;
    }
  }, [busy]);

  return (
    <dialog
      ref={ref}
      className="modal-overlay"
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault(); // React closes it, by unmounting
        if (!busy) onClose();
      }}
      onClose={() => {
        // Chromium lets a second Escape through whatever `cancel` said.
        if (ref.current?.open) return;
        if (busy) ref.current?.showModal();
        else onClose();
      }}
      onFocus={(e) => {
        lastFocused.current = e.target;
      }}
      onMouseDown={(e) => {
        pressedOutside.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && pressedOutside.current && !busy) onClose();
      }}
    >
      <div ref={sheetRef} className={`modal ${className}`.trim()} tabIndex={-1}>
        <h3 className="modal-title" id={titleId}>
          {title}
        </h3>
        {children}
      </div>
    </dialog>
  );
}
