import timeProvider from '../../timeProvider.js';

const el = (id) => document.getElementById(id);
const clock = el('clock');
const status = el('status');
const modeNote = el('mode-note');
const log = el('log');

const modeButtons = { off: el('mode-off'), local: el('mode-local'), synced: el('mode-synced') };
const START_DATE = '2014-06-07T00:00:00Z';

// Switching modes clears any pending mock frame, so each mode runs its own render loop.
let renderGeneration = 0;

function write(message) {
	const item = document.createElement('li');
	item.textContent = `${new Date().toISOString()}  ${message}`;
	log.prepend(item);
	while (log.children.length > 40) log.lastElementChild.remove();
}

function render(generation) {
	if (generation !== renderGeneration) return;
	clock.textContent = new Date().toISOString();
	requestAnimationFrame(() => render(generation));
}

function setMode(next) {
	timeProvider.deactivate();

	if (next === 'local') {
		timeProvider.activate(START_DATE, 1);
		modeNote.textContent = 'This tab owns its clock — another tab runs independently.';
	}
	if (next === 'synced') {
		// The host's anchor replaces this start date as soon as its first message lands.
		timeProvider.activate(START_DATE, 1, undefined, { sync: 'client' });
		modeNote.textContent = 'Reading the worker’s clock — open a second tab and watch them move together.';
	}
	if (next === 'off') {
		modeNote.textContent = 'Globals unpatched; this is real time.';
	}

	for (const [name, button] of Object.entries(modeButtons)) {
		button.setAttribute('aria-pressed', String(name === next));
	}
	render(++renderGeneration);
	write(`mode: ${next}`);
}

el('mode-off').addEventListener('click', () => setMode('off'));
el('mode-local').addEventListener('click', () => setMode('local'));
el('mode-synced').addEventListener('click', () => setMode('synced'));

el('advance').addEventListener('click', () => timeProvider.advanceTime(60_000));
el('speed-1').addEventListener('click', () => timeProvider.setSpeed(1));
el('speed-60').addEventListener('click', () => timeProvider.setSpeed(60));

el('schedule').addEventListener('click', () => {
	write('setTimeout(30s) registered');
	setTimeout(() => write('→ 30s timeout fired, in page scope'), 30_000);
});

async function startWorker() {
	if (!('serviceWorker' in navigator)) {
		status.textContent = 'No Service Worker support — local mode only.';
		return;
	}
	try {
		await navigator.serviceWorker.register('./sw.js', { type: 'module' });
	} catch (error) {
		// Firefox has no module Service Worker support; a classic worker would need a build step.
		status.textContent = `Module service workers unsupported here (${error.message}) — local mode only.`;
		return;
	}
	if (!navigator.serviceWorker.controller) {
		await new Promise((resolve) =>
			navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true })
		);
	}
	modeButtons.synced.disabled = false;
	status.textContent = 'Service worker controlling this page — synced mode available.';
}

setMode('local');
startWorker();
