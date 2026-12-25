import { useEffect, useRef, useState } from "react";

/** An open ⋯ / ⋮ menu with three items, plus its gap to the button (`.list-dropdown` in App.css). */
const MENU_HEIGHT = 134;

/** The ⋯ menu of a list and the ⋮ menu of a service: open and close, and which way it opens. */
export function useMenu() {
  const [open, setOpen] = useState(false);
  const [up, setUp] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    function onMouseDown(e: MouseEvent) {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      setOpen(false);
      buttonRef.current?.focus();
    }
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  function toggle() {
    const button = buttonRef.current;
    if (!open && button) {
      const limit = button.closest(".lists")?.getBoundingClientRect().bottom ?? window.innerHeight;
      setUp(button.getBoundingClientRect().bottom + MENU_HEIGHT > limit);
    }
    setOpen(!open);
  }

  /** Run an item. The button takes the focus first, so a dialog the item opens gives it back there. */
  function choose(action: () => void) {
    setOpen(false);
    buttonRef.current?.focus();
    action();
  }

  return { open, up, wrapRef, buttonRef, toggle, choose };
}
