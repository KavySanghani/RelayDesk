import { semanticAnchorSchema } from "@relaydesk/contracts";
import { type AdapterValues, ContinuityController, OwnerDatabase, type OwnerFence, OwnerRepository } from "@relaydesk/continuity";
import { type RefObject, useEffect, useRef } from "react";

type Navigation = AdapterValues["navigation"];
type Anchor = NonNullable<Navigation["anchor"]>;
const anchorSelector = semanticAnchorSchema.options.map((key) => `#${key}`).join(",");
const scrollKeys = new Set(["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End", " "]);

function scrollRatio(): number {
  const available = document.documentElement.scrollHeight - window.innerHeight;
  return available > 0 ? Math.max(0, Math.min(1, window.scrollY / available)) : 0;
}

function visibleAnchor(root: ParentNode, id: Anchor | null): HTMLElement | null {
  if (!id) return null;
  const candidate = root.querySelector<HTMLElement>(`#${id}`);
  return candidate?.getClientRects().length && !candidate.closest("[hidden]") ? candidate : null;
}

export function bindSemanticNavigation(controller: ContinuityController, root: HTMLElement, options: {
  route: Navigation["route"];
  canCapture?: () => boolean;
  applyPanel?: (panel: Navigation["activePanel"]) => void;
  readPanel?: () => Navigation["activePanel"] | undefined;
}): () => void {
  let anchor: Anchor | null = null;
  let restoreTargets: { focus: Anchor | null; anchor: Anchor | null } | null = null;
  let scrollIntentUntil = 0;
  let restoringScroll = false;
  let scrollFrame = 0;
  const fallback = () => semanticAnchorSchema.options.map((id) => visibleAnchor(root, id)).find((value) => value !== null);
  function anchorOf(element: EventTarget | null): Anchor | null {
    if (!(element instanceof HTMLElement)) return null;
    const candidate = element.closest(anchorSelector);
    return candidate && root.contains(candidate) ? candidate.id as Anchor : null;
  }

  const remove = controller.register("navigation", {
    apply(state, signal) {
      if (!signal.aborted) options.applyPanel?.(state.activePanel);
    },
    applyAfterRender(state, signal) {
      if (signal.aborted) return;
      restoreTargets = { focus: state.focus, anchor: state.anchor };
      const focusTarget = state.focus ? visibleAnchor(root, state.focus) ?? fallback() : null;
      const scrollTarget = state.anchor ? visibleAnchor(root, state.anchor) ?? fallback() : null;
      scrollIntentUntil = 0;
      restoringScroll = true;
      focusTarget?.focus({ preventScroll: true });
      if (scrollTarget) {
        scrollTarget.scrollIntoView({ block: "nearest", behavior: "instant" });
        anchor = anchorOf(scrollTarget);
      } else if (state.scrollRatio !== null) {
        const distance = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
        window.scrollTo({ top: state.scrollRatio * distance, behavior: "instant" });
      }
      scrollFrame = requestAnimationFrame(() => { restoringScroll = false; });
    },
    read() {
      const bounds = visibleAnchor(root, anchor)?.getBoundingClientRect();
      const observedAnchor = bounds && bounds.top < window.innerHeight && bounds.bottom > 0 ? anchor : null;
      const observedFocus = anchorOf(document.activeElement);
      const matchedRoute = location.pathname.replace(/\/$/, "").endsWith("/studio") ? "studio" : "resume";
      const adapt = (saved: Anchor | null | undefined, observed: Anchor | null) =>
        saved && observed && saved !== observed && !visibleAnchor(root, saved) && fallback()?.id === observed
          ? { saved, observed } : observed;
      return {
        route: matchedRoute === options.route ? matchedRoute : undefined,
        activePanel: options.readPanel?.(),
        focus: adapt(restoreTargets?.focus, observedFocus),
        anchor: adapt(restoreTargets?.anchor, observedAnchor),
        scrollRatio: observedAnchor ? { ratio: scrollRatio(), anchor: observedAnchor } : scrollRatio(),
      };
    },
  });
  const interaction = () => { restoringScroll = false; controller.cancelRestore(); };
  const scrollInteraction = () => {
    interaction();
    scrollIntentUntil = performance.now() + 500;
  };
  const pointer = (event: PointerEvent) => {
    interaction();
    if (event.clientX >= document.documentElement.clientWidth || event.clientY >= document.documentElement.clientHeight) {
      scrollIntentUntil = performance.now() + 500;
    }
  };
  const key = (event: KeyboardEvent) => {
    interaction();
    if (scrollKeys.has(event.key) && !(event.target instanceof Element &&
      event.target.closest("textarea,input,select,button,summary,[contenteditable=true]"))) {
      scrollIntentUntil = performance.now() + 500;
    }
  };
  const focus = (event: FocusEvent) => {
    // A browser can scroll the focused control into view before dispatching its scroll event.
    scrollIntentUntil = 0;
    if (restoringScroll) return;
    const next = anchorOf(event.target);
    if (next && options.canCapture?.() !== false && controller.capture("navigation", { focus: next, anchor: next })) anchor = next;
  };
  const scroll = () => {
    if (performance.now() < scrollIntentUntil && !restoringScroll && options.canCapture?.() !== false) {
      controller.capture("navigation", { scrollRatio: scrollRatio() });
    }
  };
  root.addEventListener("focusin", focus);
  window.addEventListener("pointerdown", pointer);
  window.addEventListener("keydown", key);
  window.addEventListener("wheel", scrollInteraction, { passive: true });
  window.addEventListener("touchmove", scrollInteraction, { passive: true });
  window.addEventListener("scroll", scroll, { passive: true });
  return () => {
    cancelAnimationFrame(scrollFrame);
    root.removeEventListener("focusin", focus);
    window.removeEventListener("pointerdown", pointer);
    window.removeEventListener("keydown", key);
    window.removeEventListener("wheel", scrollInteraction);
    window.removeEventListener("touchmove", scrollInteraction);
    window.removeEventListener("scroll", scroll);
    remove();
  };
}

export function useWorkspaceNavigation(
  workspaceId: string, fence: OwnerFence | null, active: boolean, root: RefObject<HTMLElement | null>,
) {
  const current = useRef<ContinuityController>(null);
  const ownerId = fence?.ownerId;
  const token = fence?.token;
  const generation = fence?.generation;
  useEffect(() => {
    if (!ownerId || !token || !generation || !active || !root.current) return;
    const db = new OwnerDatabase(ownerId);
    const controller = new ContinuityController(new OwnerRepository(db), { ownerId, token, generation }, workspaceId);
    current.current = controller;
    const release = bindSemanticNavigation(controller, root.current, { route: "resume" });
    const flush = () => { void controller.writes.flush(); };
    document.addEventListener("visibilitychange", flush);
    void controller.restore({ datasetAvailable: false }).catch(() => undefined);
    return () => {
      current.current = null;
      document.removeEventListener("visibilitychange", flush);
      release();
      void controller.writes.flush().finally(() => { controller.close(); db.close(); });
    };
  }, [active, generation, ownerId, root, token, workspaceId]);

  return async (route: Navigation["route"]) => {
    const controller = current.current;
    if (!controller) return true;
    controller.cancelRestore();
    controller.capture("navigation", { route });
    return controller.writes.flush();
  };
}
