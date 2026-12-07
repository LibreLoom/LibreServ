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
    /** When the measured interaction fires, and when the first animation it
     *  caused was seen. The gap is the interaction's start delay: work done
     *  before the animation's first frame. Kept apart from frame pacing,
     *  because a commit that delays an animation is not the animation
     *  stuttering. */
    let triggerAt = null;
    let firstAnimationAt = null;
    /** Frame counter when the first animation caused by the trigger was seen.
     *  Frames from here on are the animation's own pacing. */
    let firstAnimationFrame = null;
    window.__motionTrigger = () => {
      triggerAt = performance.now();
    };
    const noteAnimation = () => {
      if (triggerAt !== null && firstAnimationAt === null && performance.now() >= triggerAt) {
        firstAnimationAt = performance.now();
        firstAnimationFrame = frame;
      }
    };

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

    const classNameOf = (el) => {
      if (!(el instanceof Element)) return "";
      return typeof el.className === "string" ? el.className : el.getAttribute("class") || "";
    };

    const describeTarget = (el) => {
      if (!(el instanceof Element)) return { tag: "", cls: "", w: 0, h: 0 };
      const rect = el.getBoundingClientRect();
      return {
        tag: el.tagName.toLowerCase(),
        cls: classNameOf(el).slice(0, 100),
        w: Math.round(rect.width),
        h: Math.round(rect.height),
      };
    };

    // Recipes that only carry a value for another recipe, plus Tailwind margin
    // utilities. Press and state often share an element (`m-press m-state`),
    // and the marker must not hide the recipe that actually animated.
    const MARKERS = new Set(["m-state", "m-state-slow", "m-origin", "m-axis-from", "m-comet-i", "m-auto", "m-px"]);

    const recipeOf = (el) => {
      let node = el;
      for (let i = 0; i < 6 && node; i += 1, node = node.parentElement) {
        const cls = classNameOf(node);
        for (const token of cls.split(/\s+/)) {
          if (/^m-[a-z][a-z0-9-]*$/.test(token) && !MARKERS.has(token)) return token;
        }
      }
      return "";
    };

    const add = (name, properties, target) => {
      const recipe = recipeOf(target);
      // The class is cheap; the box needs a layout. Only the first sighting
      // of an animation pays for its box, so polling never forces layout on
      // a frame that is already animating.
      const cls = classNameOf(target).slice(0, 100);
      const key = `${name}|${cls}`;
      if (seen.has(key)) {
        seen.get(key).count += 1;
        return;
      }
      seen.set(key, { name, properties, recipe, target: describeTarget(target), count: 1 });
    };

    // Transition and animation events carry the property name and bubble, so a
    // capture listener on the document names every recipe that runs without
    // reading computed style or walking the tree.
    const onTransitionRun = (event) => {
      if (!(event.target instanceof Element)) return;
      noteAnimation();
      add(event.propertyName, [event.propertyName], event.target);
    };
    const onAnimationStart = (event) => {
      if (!(event.target instanceof Element)) return;
      noteAnimation();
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
      // Poll often enough to catch a 150ms Web Animation, but back off when
      // many animations are live: getAnimations() itself gets expensive in the
      // hundreds, and a probe that costs 10ms would report its own stutter.
      const pollEvery = seen.size > 24 ? 18 : 6;
      if (frame === 2 || frame % pollEvery === 0) collect();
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
        startDelay:
          triggerAt !== null && firstAnimationAt !== null
            ? Math.round(firstAnimationAt - triggerAt)
            : triggerAt === null
              ? null
              : -1,
        firstAnimationFrame,
        start,
        end: now,
      });
    };
    requestAnimationFrame(tick);
  });
}
