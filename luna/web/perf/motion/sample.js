/**
 * In-page animation sampler for `perf/motion.spec.js`.
 *
 * One call samples the main thread for a fixed window while an animation
 * plays. It is deliberately cheap, because a probe that costs a frame would
 * report its own stutter:
 *
 *   - frame intervals come from `requestAnimationFrame` timestamps;
 *   - transitions and CSS animations are named by their own events
 *     (`transitionrun`, `animationstart`, ...), which cost nothing;
 *   - `document.getAnimations()` is called three times in the whole window
 *     (it walks the tree; calling it per frame once cost 60ms a frame on a
 *     large dialog and faked a 12fps page);
 *   - long tasks are watched with a PerformanceObserver.
 *
 * Returns `{ frames, longTasks, animations, peakAnimations, start, end }`.
 */
export function sampleInPage(ms) {
  return new Promise((resolve) => {
    /** @type {number[]} */
    const frames = [];
    /** @type {{ start: number, duration: number }[]} */
    const longTasks = [];
    /** @type {Map<string, any>} */
    const seen = new Map();
    let peakAnimations = 0;
    let frame = 0;

    let observer = null;
    try {
      observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          longTasks.push({ start: entry.startTime, duration: entry.duration });
        }
      });
      observer.observe({ type: "longtask", buffered: false });
    } catch {
      observer = null;
    }

    const describeTarget = (el) => {
      if (!(el instanceof Element)) return { tag: "", cls: "", w: 0, h: 0 };
      const rect = el.getBoundingClientRect();
      return {
        tag: el.tagName.toLowerCase(),
        cls: typeof el.className === "string" ? el.className.slice(0, 100) : "",
        w: Math.round(rect.width),
        h: Math.round(rect.height),
      };
    };

    const recipeOf = (el) => {
      let node = el;
      for (let i = 0; i < 6 && node; i += 1, node = node.parentElement) {
        const cls = typeof node.className === "string" ? node.className : "";
        const match = cls.match(/(?:^|\s)(m-[a-z][a-z0-9-]*)(?:\s|$)/);
        if (match && match[1] !== "m-auto" && match[1] !== "m-px") return match[1];
      }
      return "";
    };

    const add = (name, properties, target) => {
      const described = describeTarget(target);
      const recipe = recipeOf(target);
      const key = `${name}|${described.cls}`;
      if (seen.has(key)) {
        seen.get(key).count += 1;
        return;
      }
      seen.set(key, { name, properties, recipe, target: described, count: 1 });
    };

    // Transition and animation events carry the property name and bubble, so a
    // capture listener on the document names every recipe that runs without
    // reading computed style or walking the tree.
    const onTransitionRun = (event) => {
      if (!(event.target instanceof Element)) return;
      add(event.propertyName, [event.propertyName], event.target);
    };
    const onAnimationStart = (event) => {
      if (!(event.target instanceof Element)) return;
      const properties = [];
      try {
        for (const keyframe of event.target.getAnimations()[0]?.effect?.getKeyframes() || []) {
          for (const key of Object.keys(keyframe)) {
            if (["offset", "computedOffset", "easing", "composite"].includes(key)) continue;
            if (!properties.includes(key)) properties.push(key);
          }
        }
      } catch {
        // No keyframes available; the name is still useful.
      }
      add(event.animationName, properties, event.target);
    };
    const events = [
      ["transitionrun", onTransitionRun],
      ["animationstart", onAnimationStart],
    ];
    for (const [type, handler] of events) document.addEventListener(type, handler, true);

    /** Web Animations and Motion have no events: sample them sparsely. */
    const collect = () => {
      let animations = [];
      try {
        animations = document.getAnimations();
      } catch {
        return;
      }
      peakAnimations = Math.max(peakAnimations, animations.length);
      for (const animation of animations) {
        const effect = animation.effect;
        const target = effect && "target" in effect ? effect.target : null;
        /** @type {string[]} */
        const properties = [];
        try {
          for (const keyframe of effect.getKeyframes()) {
            for (const key of Object.keys(keyframe)) {
              if (["offset", "computedOffset", "easing", "composite"].includes(key)) continue;
              if (!properties.includes(key)) properties.push(key);
            }
          }
        } catch {
          // Unsupported for this animation type.
        }
        const name =
          /** @type {any} */ (animation).animationName ||
          /** @type {any} */ (animation).transitionProperty ||
          `js:${properties.join("+") || animation.constructor?.name || "animation"}`;
        add(name, properties, target);
      }
    };

    const start = performance.now();
    let last = start;
    const tick = (now) => {
      frames.push(now - last);
      last = now;
      frame += 1;
      const elapsed = now - start;
      // Three samples in the window: start, just past the entrance's first
      // half, and the end. Enough to catch Motion's own animations without
      // making the probe part of the cost.
      if (frame === 2 || (frame > 2 && elapsed > ms * 0.45 && frame % 48 === 0)) collect();
      if (elapsed < ms) {
        requestAnimationFrame(tick);
        return;
      }
      for (const [type, handler] of events) document.removeEventListener(type, handler, true);
      observer?.disconnect();
      collect();
      resolve({
        frames,
        longTasks,
        animations: [...seen.values()],
        peakAnimations: Math.max(peakAnimations, seen.size),
        start,
        end: now,
      });
    };
    requestAnimationFrame(tick);
  });
}
