import type Lenis from "lenis";

const BAR_PX = 60;
const EDGE_PX = 24;
/** 离停靠点不足这个比例的屏高时算已经到了，避免点导航后再滚只挪一小截。 */
const MIN_STEP = 0.1;
const DURATION_S = 1;
/** 两次滚轮事件间隔超过它，算新的一次滚动。 */
const GESTURE_GAP_MS = 180;

const PAGED_QUERY = "(hover: hover) and (pointer: fine) and (min-width: 821px) and (min-height: 600px) and (prefers-reduced-motion: no-preference)";

/** 每节内容在顶栏以下居中；一屏放不下的，先停在开头再停在结尾。 */
function measureStops(): number[] {
  const view = window.innerHeight - BAR_PX;
  const max = document.documentElement.scrollHeight - window.innerHeight;
  const stops = [0];
  document.querySelectorAll<HTMLElement>(".page > section").forEach((section) => {
    const rect = section.getBoundingClientRect();
    const { paddingTop, paddingBottom } = getComputedStyle(section);
    const top = rect.top + window.scrollY + parseFloat(paddingTop);
    const bottom = rect.bottom + window.scrollY - parseFloat(paddingBottom);
    const spare = view - (bottom - top);
    if (spare >= 0) stops.push(top - BAR_PX - spare / 2);
    else {
      const start = top - BAR_PX - EDGE_PX;
      const end = bottom - window.innerHeight + EDGE_PX;
      stops.push(start);
      if (end - start > window.innerHeight * MIN_STEP) stops.push(end);
    }
  });
  stops.push(max);
  return stops.map((stop) => Math.round(Math.min(stop, max)));
}

/** 鼠标滚一下翻到下一屏。拖滚动条、键盘和点导航不受影响；触屏与小窗口保持普通滚动。 */
export function attachPagedScroll(lenis: Lenis): () => void {
  const query = window.matchMedia(PAGED_QUERY);
  const syncClass = () => document.documentElement.classList.toggle("is-paged", query.matches);
  let lastEventAt = 0;
  let peak = 0;
  let turnedAt = -Infinity;

  lenis.options.virtualScroll = ({ deltaY, event }) => {
    if (!query.matches || lenis.isStopped || event.type !== "wheel" || (event as WheelEvent).ctrlKey || deltaY === 0) return true;
    event.preventDefault();

    const now = performance.now();
    const size = Math.abs(deltaY);
    const fresh = now - lastEventAt > GESTURE_GAP_MS;
    // 触控板松手后的惯性一路变小；力度仍接近这次的峰值，才是还在继续滚
    peak = fresh ? size : Math.max(peak, size);
    const pushing = size >= peak * 0.7;
    lastEventAt = now;
    if (now - turnedAt < DURATION_S * 1000 || !(fresh || pushing)) return false;

    const y = window.scrollY;
    const slack = window.innerHeight * MIN_STEP;
    const stops = measureStops();
    const target = deltaY > 0 ? stops.find((stop) => stop > y + slack) ?? stops[stops.length - 1] : stops.filter((stop) => stop < y - slack).pop() ?? 0;
    if (Math.abs(target - y) < 1) return false;
    turnedAt = now;
    lenis.scrollTo(target, { duration: DURATION_S, easing: (t) => 1 - (1 - t) ** 4 });
    return false;
  };

  syncClass();
  query.addEventListener("change", syncClass);
  return () => {
    query.removeEventListener("change", syncClass);
    document.documentElement.classList.remove("is-paged");
  };
}
