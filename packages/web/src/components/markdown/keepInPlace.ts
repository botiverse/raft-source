/**
 * Keeps an element where it is on screen while the content around it changes
 * size: pressing a code block's wrap toggle re-wraps every message's code
 * block, and the blocks above the pressed one grow or shrink. The nearest
 * scroller is moved by however far the element moved. Not left to the
 * browser's scroll anchoring: Safari has none, and the message list turns it
 * off (VirtualMessageTimeline).
 *
 * The virtual message list compensates rows that resize above its view in its
 * own ResizeObserver. This one is created later, so in the same frame it runs
 * after the list's and corrects only what is left, before paint; a few frames
 * of requestAnimationFrame catch anything the list moves afterwards. Each pass
 * sets the position back exactly, so the corrections never add up.
 */
const FRAMES = 3;

function scrollerOf(element: HTMLElement): HTMLElement | null {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if ((overflowY === "auto" || overflowY === "scroll") && node.scrollHeight > node.clientHeight) return node;
  }
  const page = document.scrollingElement;
  return page instanceof HTMLElement ? page : null;
}

/** `resized`: an element whose size the change alters (the pressed code block), observed for the change. */
export function keepInPlace(element: HTMLElement, resized: Element | null = element.parentElement): void {
  const top = element.getBoundingClientRect().top;
  const restore = () => {
    if (!element.isConnected) return;
    const moved = element.getBoundingClientRect().top - top;
    const scroller = scrollerOf(element);
    if (scroller && Math.abs(moved) > 0.5) scroller.scrollTop += moved;
  };

  const observer = typeof ResizeObserver === "undefined" || !resized ? null : new ResizeObserver(restore);
  observer?.observe(resized!);
  let frame = 0;
  const tick = () => {
    restore();
    frame += 1;
    if (frame < FRAMES) requestAnimationFrame(tick);
    else observer?.disconnect();
  };
  requestAnimationFrame(tick);
}
