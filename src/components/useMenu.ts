import { useEffect, useLayoutEffect, useRef, useState } from "react";

/** An open ⋯ / ⋮ menu with three items, plus its gap to the button (`.list-dropdown` in App.css). */
const MENU_HEIGHT = 134;
/** The top of `.lists`, where its mask fades the content out. */
const FADE_HEIGHT = 20;

/** Arrow keys, Home and End move the focus among a menu's items. */
export function arrowFocus(e: KeyboardEvent, wrap: HTMLElement, selector: string) {
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
  const items = [...wrap.querySelectorAll<HTMLElement>(selector)];
  if (items.length === 0) return;
  e.preventDefault();
  const at = items.indexOf(document.activeElement as HTMLElement);
  const next =
    e.key === "Home" ? 0
    : e.key === "End" ? items.length - 1
    : e.key === "ArrowDown" ? (at + 1) % items.length
    : (at <= 0 ? items.length : at) - 1;
  items[next].focus();
}

/** Scroll a just-opened popup into view once, at its final size: its entrance starts smaller. */
export function revealPopup(pop: HTMLElement) {
  pop.style.animation = "none";
  pop.scrollIntoView?.({ block: "nearest" });
  pop.style.animation = "";
}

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
    const wrap = wrapRef.current;
    // Tabbed away. WebKit gives no relatedTarget on a click, which onMouseDown handles.
    function onFocusOut(e: FocusEvent) {
      if (e.relatedTarget instanceof Node && !wrap?.contains(e.relatedTarget)) setOpen(false);
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setOpen(false);
        buttonRef.current?.focus();
        return;
      }
      // Elsewhere on the page the arrows still scroll.
      if (wrap?.contains(document.activeElement))
        arrowFocus(e, wrap, ".list-dropdown-item:not(:disabled)");
    }
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    wrap?.addEventListener("focusout", onFocusOut);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
      wrap?.removeEventListener("focusout", onFocusOut);
    };
  }, [open]);

  // In a low window neither side has room, and the opened menu can start below the edge.
  useLayoutEffect(() => {
    const menu = open && wrapRef.current?.querySelector<HTMLElement>(".list-dropdown");
    if (menu) revealPopup(menu);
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
