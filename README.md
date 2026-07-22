timeProvider
============

timeProvider mocks the clock. When activated it replaces the global time APIs, so
code that was never written against this library — anything calling `new Date()`,
`setTimeout`, or `performance.now()` — sees the time you chose.

```js
import timeProvider from './timeProvider.js';

timeProvider.activate('2014-06-07T00:00:00Z', 60);

new Date();   // 2014-06-07T00:00:00.000Z
Date.now();   // 1402099200000
```

Activate as early as you can. Timers, `Date` instances, and `performance` marks
created beforehand are not adopted.

### What gets patched

| API | Notes |
| --- | --- |
| `Date`, `Date.now` | via `Proxy`, so `instanceof`, `Date.parse`, `Date.UTC` and `Date()` all still behave |
| `setTimeout`, `clearTimeout`, `setInterval`, `clearInterval` | fire on the mock clock |
| `setImmediate`, `clearImmediate` | Node only |
| `requestAnimationFrame`, `cancelAnimationFrame` | browser only |
| `performance.now` | fake ms since activation |

Each is opt-out through the `options` argument, and all default to `true`:

```js
timeProvider.activate(date, speed, tickFn, { raf: false, performance: false });
```

`deactivate()` restores every one of them to its original implementation.

### Moving the clock

Two ways, usable together.

**Acceleration.** The second argument to `activate` is a multiplier (`0 < x <= 1000`),
also settable with `setSpeed(x)`. At 60×, one real second is one fake minute, and
timers scheduled for a fake minute out fire a real second later.

**Time travel.** `advanceTime(ms)` jumps the clock instantly and synchronously fires
every timer that came due inside the jump — no waiting.

```js
setTimeout(() => console.log('an hour later'), 3600_000);
timeProvider.advanceTime(3600_000);   // fires now
```

Tick functions are *not* replayed across a jump: `advanceTime(86400_000)` would
otherwise queue 86,400 calls. They resume from the new time.

### API

| | |
| --- | --- |
| `activate(setDate, speed, tickFn, options)` | patch the globals; an unparseable `setDate` falls back to now |
| `deactivate()` | restore the globals, drop pending mock timers |
| `getDate()` / `getStartDate()` | current mock time / the date passed to `activate` |
| `setSpeed(x)` / `getSpeed()` | acceleration multiplier |
| `advanceTime(ms)` | jump the clock, firing anything due |
| `addTickFunction(name, fn)` / `removeTickFunction(name)` | run `fn` once per fake second |
| `isActive()` | whether the globals are currently patched |

Available as named exports and as a default object.

### Detecting the patch

Each mock is branded with registry symbols, so the patch is detectable and the
original recoverable from anywhere in the realm — including from code that never
imported this module:

```js
Date[Symbol.for('timeProvider.patched')];   // true
Date[Symbol.for('timeProvider.original')];  // the native Date
```

Symbol-keyed properties stay out of `Object.keys`, `JSON.stringify`, and `for...in`,
so nothing that serializes a patched global picks them up.

Examples
--------

### Node

```
npm run example
```

`app.js` activates the clock, shows the plain globals reporting 2014, fires a
one-minute timeout instantly with `advanceTime`, then lets the accelerated clock run.

### Browser: one clock for the whole domain

```
npm start        # http://localhost:8080
```

`index.html` runs in two modes. **Local** patches that tab's globals, and each tab
keeps its own clock. **Synced** makes a Service Worker the clock authority for every
page it controls: advance time in one tab and every other tab jumps with it.

Service Workers need a secure context, so the example is served over `localhost`
rather than opened from disk.

#### How the sync works

A Service Worker has its own global scope — patching `Date` inside `sw.js` does
nothing to a page's `Date`. And `Date.now()` must answer synchronously while
`postMessage` cannot, so a page can never ask the worker for the time per call.

What makes it work is that the clock is an anchor, not a counter:

```
now() = anchorFake + (realNow - anchorReal) × speed
```

The worker owns `{anchorFake, anchorReal, speed}` and broadcasts it. Every scope
shares one *real* clock, so a page holding that anchor extrapolates the shared time
exactly, with no polling and no drift. Only discrete changes — `advanceTime`,
`setSpeed`, activation — have to propagate, and only those have a window of skew.

Callbacks never leave the page. They close over DOM state and cannot be cloned across
the boundary anyway, so a synced page keeps the function locally and sends only a
registration:

```
page                                     sw.js (host)
─────────────────────────────────────────────────────────────────
setTimeout(cb, 60000)
  pending.set(id, cb)
  post {tp:'schedule', id, delay}  ──→   schedules a mock timer
  returns id            (synchronously)
                        ←── {tp:'fire', id, clock}
  cb()  ← runs here, in page scope
```

Every host message carries the current anchor, because `clients.matchAll()` resolves
a promise — a separate broadcast would always arrive *after* the synchronous drain
that fired the callback, and the callback would read a clock one message out of date.

`requestAnimationFrame` is never routed to the worker: frames belong to the page.
Only its timestamp comes from the shared clock.

Symbols cannot cross a `postMessage` boundary — structured clone throws
`DataCloneError`, and `Symbol.for()` resolves per-realm — so the protocol is
string- and number-keyed throughout. Symbols are used *within* each realm, for the
branding above.

#### Limits

- **Module Service Workers are unsupported in Firefox** (Chrome/Edge 91+, Safari 16.4+).
  The page detects the failed registration and falls back to local mode. Supporting
  Firefox would mean shipping a classic-worker build.
- **The browser terminates an idle worker**, taking pending timers with it, and
  re-running `sw.js` resets the shared clock to its start date. Pages re-sync when
  the worker returns; a long `setTimeout` registered before a termination will not fire.
- A synced page reads the anchor it last received, so a tab that was asleep during an
  `advanceTime` is momentarily behind until the next message reaches it.
- `SharedArrayBuffer` + `Atomics` would remove that skew entirely by making the anchor
  shared memory, at the cost of requiring COOP/COEP cross-origin isolation.
