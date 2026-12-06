# timeProvider

Mock JavaScript time without requiring application code to use a custom clock. When active, `timeProvider` replaces selected global time APIs so normal calls such as `new Date()`, `Date.now()`, `setTimeout()`, and `performance.now()` use a controllable clock.

Use it for demos, simulations, and tests that need a known start date, accelerated time, or deterministic time travel.

## Features

- Start at any valid `Date` or date string.
- Run from greater than `0` through `1000` times real time; fractional speeds work.
- Jump forward with `advanceTime()` and synchronously run due timers.
- Mock `Date`, timers, Node immediates, browser animation frames, CSS animations/transitions, HTML media, and `performance.now()`.
- Restore native globals with `deactivate()`.
- Optionally share a browser clock between controlled tabs through a Service Worker.

## Installation

This repository is an ES module. Import it directly from the local source, or package it in your application’s usual module workflow.

```js
import timeProvider from './timeProvider.js';
// or: import { activate, advanceTime, deactivate } from './timeProvider.js';
```

## Quick start

Activate as early as possible. Native timers, `Date` instances, and performance marks created before activation are not adopted.

```js
import timeProvider from './timeProvider.js';

timeProvider.activate('2014-06-07T00:00:00Z', 60);

new Date(); // 2014-06-07T00:00:00.000Z
Date.now(); // 1402099200000

setTimeout(() => console.log(new Date().toISOString()), 60_000);
// At 60×, this fires after about one real second.
```

Call `deactivate()` in test teardown or when mock time is no longer needed.

```js
timeProvider.deactivate();
```

## Clock behavior

The supplied date is an anchor. Mock time advances continuously from it:

```text
mock time = anchor time + real elapsed time × speed
```

At the default speed of `1`, mock time follows real time. At `60`, one real second equals one fake minute. Changing speed preserves the current fake time and pending timers’ fake-time deadlines.

```js
timeProvider.activate('2024-01-01T00:00:00Z');
timeProvider.setSpeed(0.5); // half speed
timeProvider.setSpeed(60);  // sixty times speed
```

### Time travel

`advanceTime(milliseconds)` moves the mock clock forward immediately and runs all timers due during that jump.

```js
timeProvider.activate('2024-01-01T00:00:00Z');
setTimeout(() => console.log('one hour later'), 3_600_000);
timeProvider.advanceTime(3_600_000); // logs immediately
```

Intervals run once per elapsed fake interval. Tick functions are not replayed across a jump; they resume from the new time.

## Mocked APIs

All available APIs are patched by default.

| API | Environment | Behavior |
| --- | --- | --- |
| `Date`, `Date.now()` | Browser and Node.js | Uses mock time; `Date.parse`, `Date.UTC`, and `instanceof Date` continue to work. |
| `setTimeout`, `clearTimeout` | Browser and Node.js | Schedules against fake time. |
| `setInterval`, `clearInterval` | Browser and Node.js | Repeats on a fake-time interval. |
| `setImmediate`, `clearImmediate` | Node.js | Schedules against fake time. |
| `requestAnimationFrame`, `cancelAnimationFrame` | Browser | Uses fake time; callback timestamps use mocked `performance.now()`. |
| CSS animations and transitions | Browser | Paused and driven through the Web Animations API using mock time. |
| `<audio>` and `<video>` | Browser | Paused and seeked through `currentTime` using mock time. |
| `performance.now()` | Where writable | Fake milliseconds elapsed since activation. |

Mocks can be detected or unwrapped using registry symbols:

```js
Date[Symbol.for('timeProvider.patched')];  // true
Date[Symbol.for('timeProvider.original')]; // native Date constructor
```

## API reference

### `activate(setDate, speed?, tickFunction?, options?)`

Starts the clock and patches configured globals. `setDate` accepts a `Date` or any value accepted by `new Date()`; invalid input falls back to real time. `speed` defaults to `1` and accepts finite values greater than `0` through `1000`. `tickFunction`, if supplied, runs once per fake second during normal clock movement. Returns the initial mocked `Date`.

### `deactivate()`

Restores native globals, cancels mock timers, removes tick functions, and stops the clock. It is safe to call when inactive.

### `getDate()` and `getStartDate()`

`getDate()` returns current mock time while active (real time otherwise). `getStartDate()` returns a copy of the activation date, or `null` while inactive.

### `setSpeed(speed)` and `getSpeed()`

Updates or returns the acceleration multiplier. Pending timers keep their fake due time and are re-armed at the new real-time delay.

### `advanceTime(milliseconds)`

Moves forward by non-negative fake milliseconds, runs due timers, and returns the resulting `Date`.

### `addTickFunction(name, callback)` and `removeTickFunction(name)`

Registers or removes a named callback that runs once per fake second. Reusing a name replaces its callback.

### `isActive()`

Returns whether this module currently owns active patches.

## Options

All patching options default to `true`; set an option to `false` to leave its native API unchanged.

```js
timeProvider.activate('2024-01-01T00:00:00Z', 1, undefined, {
  date: true,
  timers: true,
  immediate: true,
  raf: false,
  animations: true,
  media: true,
  performance: false
});
```

| Option | Controls |
| --- | --- |
| `date` | `Date` and `Date.now()` |
| `timers` | Timeout and interval APIs |
| `immediate` | Node.js immediate APIs |
| `raf` | Browser animation-frame APIs |
| `animations` | Browser CSS animations and transitions |
| `media` | Browser `<audio>` and `<video>` elements |
| `performance` | `performance.now()` |
| `sync` | Service Worker synchronization |

## Examples

Runnable examples are in [`examples/`](./examples):

- `examples/node.js` is a Node.js walkthrough of activation, time travel, acceleration, ticks, and cleanup.
- `examples/browser/` is a local browser demo with optional Service Worker synchronization.

Run them from the repository root:

```sh
npm run example       # Node.js example
npm start             # browser demo at http://localhost:8080
```

## Shared browser clock

The browser example can share one clock across controlled tabs. A Service Worker owns the anchor; each page receives that anchor and extrapolates time locally, keeping `Date.now()` synchronous.

```js
// examples/browser/sw.js
timeProvider.activate('2014-06-07T00:00:00Z', 1, undefined, { sync: 'host' });

// page code
timeProvider.activate('2014-06-07T00:00:00Z', 1, undefined, { sync: 'client' });
```

Timer callbacks still run in the page that registered them; only registrations and clock state cross the worker boundary.

### Synchronization limits

- Module Service Workers are unsupported in Firefox; the example falls back to local mode if registration fails.
- Browsers can terminate idle Service Workers. The supplied worker restarts at its configured start date, and pending worker-owned timers do not survive termination.
- A page may be briefly behind immediately after another tab changes speed or advances time, until it receives the new anchor.
- `requestAnimationFrame` remains page-local; only its timestamp is shared.

## CSS animations and transitions

In browsers that support the Web Animations API, CSS keyframe animations and CSS transitions are controlled by default. `timeProvider` pauses each effect and advances its `currentTime` from the mock clock, so speed changes and `advanceTime()` affect its visual state as well as JavaScript time.

```js
timeProvider.activate('2024-01-01T00:00:00Z', 1);
timeProvider.advanceTime(500); // CSS animations advance 500 ms immediately
```

Set `{ animations: false }` to leave CSS animations and transitions on the browser’s native timeline.

## HTML media

Regular `<audio>` and `<video>` elements are controlled by default. While the mock is active, media is paused and its `currentTime` is projected from mock time. This keeps video frames and media time deterministic when the clock speed changes or when `advanceTime()` jumps forward.

```js
timeProvider.activate('2024-01-01T00:00:00Z');
video.play();
timeProvider.advanceTime(10_000); // the video seeks ten mock seconds forward
```

Set `{ media: false }` to leave media on its native timeline. The controller is intended for regular, seekable media; live streams, DRM-protected media, buffering behavior, and Web Audio API graphs are outside its scope. Audio remains paused while mock-controlled, so this mode is designed for deterministic media state and video rendering rather than audible accelerated playback.

## Notes

- This library changes process/page globals. Coordinate activation order if another clock-mocking library is in the same realm.
- `deactivate()` restores a global only if `timeProvider` still owns that patch, so it does not overwrite a later patch from another library.
- Native timer resolution still applies; extremely short real-time waits depend on the host runtime’s timer granularity.
