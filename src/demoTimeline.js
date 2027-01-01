// Relative to the start of playback, excluding time spent paused.
const STAGE_TIMES = [250, 1950, 6500, 8400, 12100, 14300, 16100, 18400];

export function createDemoTimeline(onStage, onEnd, clock = window) {
  let index = 0;
  let timer = null;
  let due = 0;
  let remaining = 0;
  let active = false;

  function schedule(delay) {
    due = clock.performance.now() + delay;
    timer = clock.setTimeout(() => {
      timer = null;
      index++;
      onStage(index);
      if (index === STAGE_TIMES.length) {
        active = false;
        onEnd();
      } else {
        schedule(STAGE_TIMES[index] - STAGE_TIMES[index - 1]);
      }
    }, delay);
  }

  function stop() {
    if (timer !== null) clock.clearTimeout(timer);
    timer = null;
    active = false;
  }

  return {
    get active() {
      return active;
    },
    start() {
      stop();
      active = true;
      index = 0;
      schedule(STAGE_TIMES[0]);
    },
    stop,
    setPaused(paused) {
      if (!active) return;
      if (paused && timer !== null) {
        remaining = Math.max(0, due - clock.performance.now());
        clock.clearTimeout(timer);
        timer = null;
      } else if (!paused && timer === null) {
        schedule(remaining);
      }
    }
  };
}
