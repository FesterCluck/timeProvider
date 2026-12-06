const PATCHED = Symbol.for('timeProvider.patched');
const ORIGINAL = Symbol.for('timeProvider.original');

const OriginalDate = globalThis.Date;
const OriginalSetTimeout = globalThis.setTimeout;
const OriginalClearTimeout = globalThis.clearTimeout;
const OriginalSetInterval = globalThis.setInterval;
const OriginalClearInterval = globalThis.clearInterval;
const OriginalSetImmediate = globalThis.setImmediate;
const OriginalClearImmediate = globalThis.clearImmediate;
const OriginalRAF = globalThis.requestAnimationFrame;
const OriginalCAF = globalThis.cancelAnimationFrame;
const OriginalPerformance = globalThis.performance;
const OriginalPerformanceNow = OriginalPerformance ? OriginalPerformance.now : undefined;
const OriginalDatePrototypeConstructor = OriginalDate.prototype.constructor;

// The driver must never route through a patched global, or the fake clock feeds itself.
const callSetTimeout = (fn, ms) => OriginalSetTimeout.call(globalThis, fn, ms);
const callClearTimeout = (id) => OriginalClearTimeout.call(globalThis, id);

const TICK_INTERVAL_FAKE_MS = 1000;
const FRAME_FAKE_MS = 16;
const MAX_TICKS_PER_DRIVE = 1000;

const KIND_PRIORITY = { immediate: 0, timeout: 1, interval: 1, raf: 2 };

let active = false;
let patches = {};
let syncRole = false;

let startDate = null;
let anchorFake = 0;
let anchorReal = 0;
let speed = 1;
let performanceOrigin = 0;

const timers = new Map();
const tickFunctions = new Map();
let nextTimerId = 1;
let driverId = null;
let nextTickFake = 0;
let driving = false;

const cssAnimations = new Map();
let animationDriverId = null;
let animationDriverUsesRAF = false;
let animationListenerAttached = false;

const mediaElements = new Map();
let mediaDriverId = null;
let mediaDriverUsesRAF = false;
let mediaListenerAttached = false;
const pausesByMock = new WeakSet();

function realNow() {
	return OriginalDate.now();
}

function now() {
	return anchorFake + (realNow() - anchorReal) * speed;
}

function reanchor(fakeMs = now()) {
	anchorFake = fakeMs;
	anchorReal = realNow();
}

function clampSpeed(multiplier) {
	const value = Number(multiplier);
	if (!Number.isFinite(value)) return 1;
	if (value > 1000) return 1000;
	if (value <= 0) return 1;
	return value;
}

function toDelay(delay) {
	const value = Number(delay);
	return Number.isFinite(value) ? value : 0;
}

function brand(mock, original) {
	mock[PATCHED] = true;
	mock[ORIGINAL] = original;
	return mock;
}

// Callbacks must not be able to halt the drain, so surface throws the way a real timer would.
function invoke(callback, args) {
	try {
		callback(...args);
	} catch (error) {
		queueMicrotask(() => {
			throw error;
		});
	}
}

const MockDate = new Proxy(OriginalDate, {
	construct(target, args, newTarget) {
		if (args.length === 0) return Reflect.construct(target, [Math.floor(now())], newTarget);
		return Reflect.construct(target, args, newTarget);
	},
	apply() {
		return new OriginalDate(Math.floor(now())).toString();
	},
	get(target, prop, receiver) {
		if (prop === 'now') return mockDateNow;
		if (prop === PATCHED) return true;
		if (prop === ORIGINAL) return OriginalDate;
		return Reflect.get(target, prop, receiver);
	}
});

const mockDateNow = brand(() => Math.floor(now()), OriginalDate.now);

function schedule(kind, callback, delay, args) {
	const id = nextTimerId++;
	timers.set(id, { kind, callback, args, delay, dueFake: now() + delay, remote: false });
	rescheduleDriver();
	return id;
}

// A client owns the callback but not the clock, so the host schedules and messages back.
function delegate(kind, callback, delay, args) {
	const id = nextTimerId++;
	timers.set(id, { kind, callback, args, delay, dueFake: Infinity, remote: true });
	postToHost({ tp: 'schedule', id, kind, delay });
	return id;
}

function scheduleOrDelegate(kind, callback, delay, args) {
	if (typeof callback !== 'function') return 0;
	if (syncRole === 'client') return delegate(kind, callback, delay, args);
	return schedule(kind, callback, delay, args);
}

const mockSetTimeout = brand(function setTimeout(callback, delay = 0, ...args) {
	return scheduleOrDelegate('timeout', callback, Math.max(0, toDelay(delay)), args);
}, OriginalSetTimeout);

const mockSetInterval = brand(function setInterval(callback, delay = 0, ...args) {
	return scheduleOrDelegate('interval', callback, Math.max(1, toDelay(delay)), args);
}, OriginalSetInterval);

const mockSetImmediate = brand(function setImmediate(callback, ...args) {
	return scheduleOrDelegate('immediate', callback, 0, args);
}, OriginalSetImmediate);

// Frames belong to the page, so this always stays local — only its timestamp is shared.
const mockRAF = brand(function requestAnimationFrame(callback) {
	if (typeof callback !== 'function') return 0;
	return schedule('raf', callback, FRAME_FAKE_MS, []);
}, OriginalRAF);

function clearTimer(id) {
	const timer = timers.get(id);
	if (!timer) return;
	if (timer.remote) postToHost({ tp: 'clear', id });
	timers.delete(id);
	rescheduleDriver();
}

const mockClearTimeout = brand(function clearTimeout(id) {
	clearTimer(id);
}, OriginalClearTimeout);

const mockClearInterval = brand(function clearInterval(id) {
	clearTimer(id);
}, OriginalClearInterval);

const mockClearImmediate = brand(function clearImmediate(id) {
	clearTimer(id);
}, OriginalClearImmediate);

const mockCAF = brand(function cancelAnimationFrame(id) {
	clearTimer(id);
}, OriginalCAF);

const mockPerformanceNow = brand(function performanceNow() {
	return now() - performanceOrigin;
}, OriginalPerformanceNow);

function nextDue(limit) {
	let bestId = null;
	let best = null;
	for (const [id, timer] of timers) {
		if (timer.dueFake > limit) continue;
		if (
			best === null ||
			timer.dueFake < best.dueFake ||
			(timer.dueFake === best.dueFake &&
				(KIND_PRIORITY[timer.kind] < KIND_PRIORITY[best.kind] ||
					(KIND_PRIORITY[timer.kind] === KIND_PRIORITY[best.kind] && id < bestId)))
		) {
			bestId = id;
			best = timer;
		}
	}
	return best === null ? null : { id: bestId, timer: best };
}

function runDue() {
	for (;;) {
		const due = nextDue(now());
		if (due === null) return;
		const { id, timer } = due;
		if (timer.kind === 'interval') timer.dueFake += timer.delay;
		else timers.delete(id);
		invoke(timer.callback, timer.kind === 'raf' ? [mockPerformanceNow()] : timer.args);
	}
}

function runTickFunctions() {
	for (const callback of tickFunctions.values()) invoke(callback, []);
}

function drive() {
	driverId = null;
	driving = true;
	runDue();
	if (syncRole !== 'client') {
		let fired = 0;
		while (now() >= nextTickFake && fired < MAX_TICKS_PER_DRIVE) {
			nextTickFake += TICK_INTERVAL_FAKE_MS;
			fired++;
			runTickFunctions();
		}
		// Only reachable if the driver was starved; drop the rest rather than flood.
		if (now() >= nextTickFake) resetTickSchedule();
	}
	driving = false;
	scheduleDriver();
}

function resetTickSchedule() {
	nextTickFake = now() + TICK_INTERVAL_FAKE_MS;
}

function startDriver() {
	resetTickSchedule();
	scheduleDriver();
}

function stopDriver() {
	if (driverId === null) return;
	callClearTimeout(driverId);
	driverId = null;
}

function nextDriverDeadline() {
	let deadline = Infinity;
	for (const timer of timers.values()) {
		if (!timer.remote && timer.dueFake < deadline) deadline = timer.dueFake;
	}
	if (syncRole !== 'client' && tickFunctions.size > 0 && nextTickFake < deadline) {
		deadline = nextTickFake;
	}
	return deadline;
}

function scheduleDriver() {
	stopDriver();
	if (!active) return;
	const deadline = nextDriverDeadline();
	if (deadline === Infinity) return;
	const fakeDelay = Math.max(0, deadline - now());
	// Native timers cap long delays; re-arm at the cap until the mock deadline arrives.
	const realDelay = Math.min(0x7fffffff, fakeDelay / speed);
	driverId = callSetTimeout(drive, realDelay);
}

function rescheduleDriver() {
	if (active && !driving) scheduleDriver();
}

/* CSS animations and transitions have their own browser timeline, independent of
 * Date and timers. Pause them and update their Web Animations currentTime from
 * the mock clock. */
function canControlCssAnimations() {
	return typeof document !== 'undefined' && typeof document.getAnimations === 'function';
}

function isCssEffect(animation) {
	if (typeof CSSAnimation !== 'undefined' && animation instanceof CSSAnimation) return true;
	if (typeof CSSTransition !== 'undefined' && animation instanceof CSSTransition) return true;
	return animation && animation.constructor &&
		(animation.constructor.name === 'CSSAnimation' || animation.constructor.name === 'CSSTransition');
}

function adoptCssAnimation(animation, fakeTime) {
	if (!isCssEffect(animation) || cssAnimations.has(animation)) return;
	const currentTime = Number(animation.currentTime);
	cssAnimations.set(animation, {
		fakeTime,
		currentTime: Number.isFinite(currentTime) ? currentTime : 0,
		playbackRate: Number.isFinite(animation.playbackRate) ? animation.playbackRate : 1,
		wasPaused: animation.playState === 'paused',
		wasFinished: animation.playState === 'finished'
	});
	try {
		animation.pause();
	} catch {
		// Idle or detached animations cannot always be paused; retry on the next frame.
	}
}

function syncCssAnimations() {
	if (!active || !patches.animations || !canControlCssAnimations()) return;
	const fakeTime = now();
	for (const animation of document.getAnimations({ subtree: true })) adoptCssAnimation(animation, fakeTime);
	for (const [animation, state] of cssAnimations) {
		if (animation.playState === 'idle') {
			cssAnimations.delete(animation);
			continue;
		}
		try {
			animation.currentTime = state.currentTime + (state.wasPaused ? 0 : (fakeTime - state.fakeTime) * state.playbackRate);
			if (animation.playState !== 'paused') animation.pause();
		} catch {
			cssAnimations.delete(animation);
		}
	}
}

function driveCssAnimations() {
	animationDriverId = null;
	syncCssAnimations();
	startCssAnimationDriver();
}

function onCssAnimationStart() {
	syncCssAnimations();
	startCssAnimationDriver();
}

function startCssAnimationDriver() {
	if (!active || !patches.animations || !canControlCssAnimations()) return;
	if (!animationListenerAttached) {
		document.addEventListener('animationstart', onCssAnimationStart, true);
		document.addEventListener('transitionrun', onCssAnimationStart, true);
		animationListenerAttached = true;
	}
	if (animationDriverId !== null || cssAnimations.size === 0) return;
	if (OriginalRAF) {
		animationDriverUsesRAF = true;
		animationDriverId = OriginalRAF.call(globalThis, driveCssAnimations);
	} else {
		animationDriverUsesRAF = false;
		animationDriverId = callSetTimeout(driveCssAnimations, FRAME_FAKE_MS);
	}
}

function stopCssAnimationDriver() {
	if (animationDriverId !== null) {
		if (animationDriverUsesRAF && OriginalCAF) OriginalCAF.call(globalThis, animationDriverId);
		else callClearTimeout(animationDriverId);
	}
	animationDriverId = null;
	if (animationListenerAttached) {
		document.removeEventListener('animationstart', onCssAnimationStart, true);
		document.removeEventListener('transitionrun', onCssAnimationStart, true);
		animationListenerAttached = false;
	}
	for (const [animation, state] of cssAnimations) {
		try {
			animation.playbackRate = state.playbackRate;
			if (state.wasFinished) animation.finish();
			else if (!state.wasPaused) animation.play();
		} catch {
			// An animation may have been removed from the document while mocked.
		}
	}
	cssAnimations.clear();
}

/* Audio and video use HTMLMediaElement's media timeline rather than Date. Keep
 * regular, seekable media paused and project the mock clock onto currentTime. */
function canControlMedia() {
	return typeof document !== 'undefined' && typeof HTMLMediaElement !== 'undefined';
}

function adoptMediaElement(media, fakeTime) {
	if (!(media instanceof HTMLMediaElement) || mediaElements.has(media)) return;
	const currentTime = Number(media.currentTime);
	mediaElements.set(media, {
		fakeTime,
		currentTime: Number.isFinite(currentTime) ? currentTime : 0,
		playbackRate: Number.isFinite(media.playbackRate) ? media.playbackRate : 1,
		wasPaused: media.paused,
		wasEnded: media.ended
	});
	if (!media.paused) {
		pausesByMock.add(media);
		media.pause();
	}
}

function syncMediaElements() {
	if (!active || !patches.media || !canControlMedia()) return;
	const fakeTime = now();
	for (const media of document.querySelectorAll('audio, video')) adoptMediaElement(media, fakeTime);
	for (const [media, state] of mediaElements) {
		if (!media.isConnected) {
			mediaElements.delete(media);
			continue;
		}
		try {
			const elapsed = state.wasPaused || state.wasEnded ? 0 : (fakeTime - state.fakeTime) / 1000;
			media.currentTime = state.currentTime + elapsed * state.playbackRate;
			if (!media.paused) {
				pausesByMock.add(media);
				media.pause();
			}
		} catch {
			mediaElements.delete(media);
		}
	}
}

function driveMedia() {
	mediaDriverId = null;
	syncMediaElements();
	startMediaDriver();
}

function onMediaPlay(event) {
	if (!active || !patches.media || !canControlMedia()) return;
	const media = event.target;
	adoptMediaElement(media, now());
	const state = mediaElements.get(media);
	if (state) {
		state.currentTime = Number.isFinite(media.currentTime) ? media.currentTime : state.currentTime;
		state.fakeTime = now();
		state.wasPaused = false;
		state.wasEnded = false;
	}
	syncMediaElements();
	startMediaDriver();
}

function onMediaPause(event) {
	if (pausesByMock.has(event.target)) {
		pausesByMock.delete(event.target);
		return;
	}
	if (!active || !patches.media) return;
	const state = mediaElements.get(event.target);
	if (!state) return;
	state.currentTime = Number.isFinite(event.target.currentTime) ? event.target.currentTime : state.currentTime;
	state.fakeTime = now();
	state.wasPaused = true;
}

function onMediaMetadata() {
	syncMediaElements();
	startMediaDriver();
}

function startMediaDriver() {
	if (!active || !patches.media || !canControlMedia()) return;
	if (!mediaListenerAttached) {
		document.addEventListener('play', onMediaPlay, true);
		document.addEventListener('pause', onMediaPause, true);
		document.addEventListener('loadedmetadata', onMediaMetadata, true);
		mediaListenerAttached = true;
	}
	if (mediaDriverId !== null || ![...mediaElements.values()].some((state) => !state.wasPaused && !state.wasEnded)) return;
	if (OriginalRAF) {
		mediaDriverUsesRAF = true;
		mediaDriverId = OriginalRAF.call(globalThis, driveMedia);
	} else {
		mediaDriverUsesRAF = false;
		mediaDriverId = callSetTimeout(driveMedia, FRAME_FAKE_MS);
	}
}

function stopMediaDriver() {
	if (mediaDriverId !== null) {
		if (mediaDriverUsesRAF && OriginalCAF) OriginalCAF.call(globalThis, mediaDriverId);
		else callClearTimeout(mediaDriverId);
	}
	mediaDriverId = null;
	if (mediaListenerAttached) {
		document.removeEventListener('play', onMediaPlay, true);
		document.removeEventListener('pause', onMediaPause, true);
		document.removeEventListener('loadedmetadata', onMediaMetadata, true);
		mediaListenerAttached = false;
	}
	for (const [media, state] of mediaElements) {
		try {
			media.playbackRate = state.playbackRate;
			if (!state.wasPaused && !state.wasEnded) media.play().catch(() => {});
		} catch {
			// Playback can be denied by browser autoplay policy or a detached element.
		}
	}
	mediaElements.clear();
}

function applyPatches() {
	if (patches.date) {
		globalThis.Date = MockDate;
		OriginalDate.prototype.constructor = MockDate;
	}
	if (patches.timers) {
		globalThis.setTimeout = mockSetTimeout;
		globalThis.clearTimeout = mockClearTimeout;
		globalThis.setInterval = mockSetInterval;
		globalThis.clearInterval = mockClearInterval;
	}
	if (patches.immediate && OriginalSetImmediate) {
		globalThis.setImmediate = mockSetImmediate;
		globalThis.clearImmediate = mockClearImmediate;
	}
	if (patches.raf && OriginalRAF) {
		globalThis.requestAnimationFrame = mockRAF;
		globalThis.cancelAnimationFrame = mockCAF;
	}
	if (patches.performance && OriginalPerformanceNow) {
		OriginalPerformance.now = mockPerformanceNow;
	}
}

// Restore only what is still ours; if another library patched over us, its patch wins.
function restore(target, key, mock, original) {
	if (target[key] === mock) target[key] = original;
}

function removePatches() {
	restore(globalThis, 'Date', MockDate, OriginalDate);
	restore(OriginalDate.prototype, 'constructor', MockDate, OriginalDatePrototypeConstructor);
	restore(globalThis, 'setTimeout', mockSetTimeout, OriginalSetTimeout);
	restore(globalThis, 'clearTimeout', mockClearTimeout, OriginalClearTimeout);
	restore(globalThis, 'setInterval', mockSetInterval, OriginalSetInterval);
	restore(globalThis, 'clearInterval', mockClearInterval, OriginalClearInterval);
	restore(globalThis, 'setImmediate', mockSetImmediate, OriginalSetImmediate);
	restore(globalThis, 'clearImmediate', mockClearImmediate, OriginalClearImmediate);
	restore(globalThis, 'requestAnimationFrame', mockRAF, OriginalRAF);
	restore(globalThis, 'cancelAnimationFrame', mockCAF, OriginalCAF);
	if (OriginalPerformance) restore(OriginalPerformance, 'now', mockPerformanceNow, OriginalPerformanceNow);
}

export function activate(setDate, multiplier, tickFunction, options = {}) {
	if (active) deactivate();

	const { sync = false, ...patchOptions } = options;
	const requested = setDate instanceof OriginalDate ? setDate : new OriginalDate(setDate);
	startDate = Number.isNaN(requested.getTime()) ? new OriginalDate(realNow()) : requested;

	speed = clampSpeed(multiplier);
	anchorFake = startDate.getTime();
	anchorReal = realNow();
	performanceOrigin = anchorFake;

	patches = { date: true, timers: true, immediate: true, raf: true, performance: true, animations: true, media: true, ...patchOptions };
	syncRole = resolveSyncRole(sync);
	active = true;

	if (typeof tickFunction === 'function') tickFunctions.set('_main', tickFunction);

	applyPatches();
	syncCssAnimations();
	startCssAnimationDriver();
	syncMediaElements();
	startMediaDriver();
	startDriver();
	startSync();
	if (syncRole === 'client' && tickFunctions.has('_main')) postToHost({ tp: 'tick-register', name: '_main' });

	return getDate();
}

export function deactivate() {
	if (!active) return;
	stopSync();
	stopCssAnimationDriver();
	stopMediaDriver();
	stopDriver();
	removePatches();
	timers.clear();
	tickFunctions.clear();
	startDate = null;
	speed = 1;
	patches = {};
	syncRole = false;
	active = false;
}

export function isActive() {
	return active;
}

export function getDate() {
	return new OriginalDate(active ? Math.floor(now()) : realNow());
}

export function getStartDate() {
	return startDate === null ? null : new OriginalDate(startDate.getTime());
}

export function getSpeed() {
	return speed;
}

export function setSpeed(multiplier) {
	if (syncRole === 'client') {
		postToHost({ tp: 'speed', speed: multiplier });
		return speed;
	}
	reanchor();
	speed = clampSpeed(multiplier);
	rescheduleDriver();
	syncCssAnimations();
	syncMediaElements();
	broadcastAnchor();
	return speed;
}

export function advanceTime(ms) {
	const amount = Math.max(0, toDelay(ms));
	if (syncRole === 'client') {
		postToHost({ tp: 'advance', ms: amount });
		return getDate();
	}
	reanchor(now() + amount);
	resetTickSchedule();
	broadcastAnchor();
	// Timers due inside the jump all fire; tick functions are not replayed across it.
	driving = true;
	runDue();
	driving = false;
	scheduleDriver();
	syncCssAnimations();
	syncMediaElements();
	return getDate();
}

export function addTickFunction(name, callback) {
	if (typeof callback !== 'function') return;
	const wasEmpty = tickFunctions.size === 0;
	tickFunctions.set(name, callback);
	if (wasEmpty && active) resetTickSchedule();
	if (syncRole === 'client') postToHost({ tp: 'tick-register', name });
	rescheduleDriver();
}

export function removeTickFunction(name) {
	tickFunctions.delete(name);
	if (syncRole === 'client') postToHost({ tp: 'tick-remove', name });
	rescheduleDriver();
}

/* ---------------------------------------------------------------------------
 * Shared clock across a domain.
 *
 * Date.now() must answer synchronously and postMessage cannot, so a client
 * never asks the host for the time. It receives the host's anchor and
 * extrapolates locally: every scope shares one real clock, so the fake time
 * derived from {anchorFake, anchorReal, speed} is exact between changes.
 * Only advanceTime/setSpeed/activate/deactivate need to propagate.
 *
 * Symbols cannot cross a postMessage boundary (structured clone throws
 * DataCloneError), so this protocol is string- and number-keyed throughout.
 * ------------------------------------------------------------------------ */

const remoteTimers = new Map();

function isServiceWorkerScope() {
	return typeof ServiceWorkerGlobalScope !== 'undefined' && globalThis instanceof ServiceWorkerGlobalScope;
}

function serviceWorkerContainer() {
	return typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined;
}

function resolveSyncRole(sync) {
	if (!sync) return false;
	const role = sync === 'auto' ? (isServiceWorkerScope() ? 'host' : 'client') : sync;
	if (role === 'host' && !isServiceWorkerScope()) {
		throw new Error("timeProvider: sync 'host' requires a ServiceWorkerGlobalScope");
	}
	if (role === 'client' && !serviceWorkerContainer()) {
		throw new Error("timeProvider: sync 'client' requires navigator.serviceWorker");
	}
	return role;
}

function clockPayload() {
	return {
		anchorFake,
		anchorReal,
		speed,
		performanceOrigin,
		startDate: startDate === null ? null : startDate.getTime()
	};
}

// Every host message carries the anchor. clients.matchAll() resolves a promise, so a
// broadcast always lands after the synchronous drain that fired the callbacks — a client
// would otherwise run them against a clock one message out of date.
function hostMessage(message) {
	return { ...message, clock: clockPayload() };
}

function broadcastAnchor() {
	if (syncRole !== 'host') return;
	globalThis.clients.matchAll({ includeUncontrolled: true }).then((list) => {
		for (const client of list) client.postMessage(hostMessage({ tp: 'clock' }));
	});
}

function postToHost(message) {
	const container = serviceWorkerContainer();
	if (container && container.controller) container.controller.postMessage(message);
}

function clientKey(clientId, remoteId) {
	return `${clientId}:${remoteId}`;
}

function onHostMessage(event) {
	const message = event.data;
	if (!message || typeof message.tp !== 'string') return;
	const client = event.source;

	switch (message.tp) {
		case 'hello':
			client.postMessage(hostMessage({ tp: 'clock' }));
			break;
		case 'schedule': {
			const key = clientKey(client.id, message.id);
			let localId;
			localId = schedule(
				message.kind,
				() => {
					if (message.kind !== 'interval') remoteTimers.delete(key);
					client.postMessage(hostMessage({ tp: 'fire', id: message.id }));
				},
				message.delay,
				[]
			);
			remoteTimers.set(key, localId);
			break;
		}
		case 'clear': {
			const key = clientKey(client.id, message.id);
			clearTimer(remoteTimers.get(key));
			remoteTimers.delete(key);
			break;
		}
		case 'tick-register':
			tickFunctions.set(clientKey(client.id, message.name), () =>
				client.postMessage(hostMessage({ tp: 'tick', name: message.name }))
			);
			break;
		case 'tick-remove':
			tickFunctions.delete(clientKey(client.id, message.name));
			break;
		case 'advance':
			advanceTime(message.ms);
			break;
		case 'speed':
			setSpeed(message.speed);
			break;
	}
}

function applyClock(clock) {
	anchorFake = clock.anchorFake;
	anchorReal = clock.anchorReal;
	speed = clock.speed;
	performanceOrigin = clock.performanceOrigin;
	startDate = clock.startDate === null ? null : new OriginalDate(clock.startDate);
}

function onClientMessage(event) {
	const message = event.data;
	if (!message || typeof message.tp !== 'string') return;

	// Adopt the anchor before dispatching, so a callback never runs on a stale clock.
	if (message.clock) applyClock(message.clock);

	if (message.tp === 'clock') return;
	if (message.tp === 'fire') {
		const timer = timers.get(message.id);
		if (!timer) return;
		if (timer.kind !== 'interval') timers.delete(message.id);
		invoke(timer.callback, timer.args);
		return;
	}
	if (message.tp === 'tick') {
		const callback = tickFunctions.get(message.name);
		if (callback) invoke(callback, []);
	}
}

function sayHello() {
	postToHost({ tp: 'hello' });
}

function startSync() {
	if (syncRole === 'host') {
		globalThis.addEventListener('message', onHostMessage);
		broadcastAnchor();
	}
	if (syncRole === 'client') {
		const container = serviceWorkerContainer();
		container.addEventListener('message', onClientMessage);
		// The worker is terminated when idle; re-sync whenever it or the page comes back.
		container.addEventListener('controllerchange', sayHello);
		if (typeof document !== 'undefined') document.addEventListener('visibilitychange', sayHello);
		sayHello();
	}
}

function stopSync() {
	if (syncRole === 'host') {
		globalThis.removeEventListener('message', onHostMessage);
		remoteTimers.clear();
	}
	if (syncRole === 'client') {
		const container = serviceWorkerContainer();
		for (const [id, timer] of timers) {
			if (timer.remote) postToHost({ tp: 'clear', id });
		}
		for (const name of tickFunctions.keys()) postToHost({ tp: 'tick-remove', name });
		container.removeEventListener('message', onClientMessage);
		container.removeEventListener('controllerchange', sayHello);
		if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', sayHello);
	}
}

export default {
	activate,
	deactivate,
	isActive,
	getDate,
	getStartDate,
	getSpeed,
	setSpeed,
	advanceTime,
	addTickFunction,
	removeTickFunction
};
