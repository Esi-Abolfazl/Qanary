import { useEffect, useLayoutEffect, useRef, useState } from "react";

/** An open ⋯ / ⋮ menu with three items, plus its gap to the button (`.list-dropdown` in App.css). */
const MENU_HEIGHT = 134;
/** The top of `.lists`, where its mask fades the content out. */
const FADE_HEIGHT = 20;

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

  // In a low window neither side has room, and the opened menu can start below the edge. The second
  // look is for the opening animation, which starts smaller than the menu.
  useLayoutEffect(() => {
    const menu = open && wrapRef.current?.querySelector(".list-dropdown");
    if (!menu) return;
    const reveal = () => menu.scrollIntoView?.({ block: "nearest" });
    reveal();
    menu.addEventListener("animationend", reveal, { once: true });
  }, [open]);

  function toggle() {
    const button = buttonRef.current;
    if (!open && button) {
      const area = button.closest(".lists")?.getBoundingClientRect();
      const { top, bottom } = button.getBoundingClientRect();
      // With no room on either side it opens downward: the lists can scroll down to it, never up.
      setUp(
        bottom + MENU_HEIGHT > (area?.bottom ?? window.innerHeight) &&
          top - MENU_HEIGHT >= (area ? area.top + FADE_HEIGHT : 0),
      );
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
