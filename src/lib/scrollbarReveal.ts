// Scrollbars inside the page (dialog lists, popovers, panels) stay hidden
// until the pointer is over them or they scroll, like macOS overlay
// scrollbars. CSS covers hover and keyboard focus; this marks an element
// with data-scrollbar-visible while it scrolls so wheel and touch scrolling
// show the bar too, then hides it again once scrolling has settled.

const HIDE_AFTER_MS = 800;

export const installScrollbarReveal = () => {
  const timers = new WeakMap<Element, number>();

  addEventListener(
    'scroll',
    (event) => {
      const el = event.target;
      // The page scrollbar keeps its normal behaviour
      if (!(el instanceof Element) || el === document.documentElement) return;

      const pending = timers.get(el);
      if (pending === undefined) el.setAttribute('data-scrollbar-visible', '');
      else clearTimeout(pending);

      timers.set(
        el,
        window.setTimeout(() => {
          el.removeAttribute('data-scrollbar-visible');
          timers.delete(el);
        }, HIDE_AFTER_MS)
      );
    },
    // Capture, since element scroll events don't bubble
    { passive: true, capture: true }
  );
};
