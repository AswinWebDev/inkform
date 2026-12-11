import { useCallback, useLayoutEffect, useRef, useState, type HTMLAttributes, type ReactNode } from "react";
import { Icon } from "./Icon.tsx";

/**
 * A row that scrolls sideways when it doesn't fit (look tabs, motion chips, the object list
 * and tool rail on a phone). Arrow buttons appear at an end only while there is more to see
 * that way, so the row works with a mouse wheel too, not just a trackpad or a finger; a soft
 * fade marks the hidden side. The chosen item (`active` changes) is scrolled into view.
 * A row that scrolls up and down instead never shows arrows.
 */
export function ScrollRow({
  className,
  wrapClassName,
  active,
  children,
  ...rest
}: HTMLAttributes<HTMLDivElement> & { wrapClassName?: string; active?: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });

  const update = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setEdges((e) => (e.left === left && e.right === right ? e : { left, right }));
  }, []);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    update();
    const ro = new ResizeObserver(update);
    const watch = () => {
      ro.disconnect();
      ro.observe(el);
      for (const c of Array.from(el.children)) ro.observe(c);
    };
    watch();
    const mo = new MutationObserver(() => {
      watch();
      update();
    });
    mo.observe(el, { childList: true, subtree: true, characterData: true });
    el.addEventListener("scroll", update, { passive: true });
    return () => {
      ro.disconnect();
      mo.disconnect();
      el.removeEventListener("scroll", update);
    };
  }, [update]);

  // the chosen chip in view (without scrolling anything but this row)
  useLayoutEffect(() => {
    const el = ref.current;
    const on = el?.querySelector<HTMLElement>('[aria-checked="true"], [aria-current="true"], .on');
    if (!el || !on || el.scrollWidth <= el.clientWidth) return;
    const r = on.getBoundingClientRect();
    const b = el.getBoundingClientRect();
    const pad = 32;
    if (r.left < b.left + pad) el.scrollLeft -= b.left + pad - r.left;
    else if (r.right > b.right - pad) el.scrollLeft += r.right - (b.right - pad);
  }, [active]);

  const go = (dir: -1 | 1) => {
    const el = ref.current;
    if (!el) return;
    el.scrollBy({ left: dir * Math.max(80, el.clientWidth * 0.7), behavior: "smooth" });
  };

  return (
    <div className={`scroll-row${wrapClassName ? ` ${wrapClassName}` : ""}${edges.left ? " more-left" : ""}${edges.right ? " more-right" : ""}`}>
      <div ref={ref} className={className} {...rest}>
        {children}
      </div>
      {edges.left ? (
        <button type="button" className="scroll-arrow left" tabIndex={-1} aria-label="Scroll left" onClick={() => go(-1)}>
          <Icon name="chevl" size={14} />
        </button>
      ) : null}
      {edges.right ? (
        <button type="button" className="scroll-arrow right" tabIndex={-1} aria-label="Scroll right" onClick={() => go(1)}>
          <Icon name="chevr" size={14} />
        </button>
      ) : null}
    </div>
  );
}
