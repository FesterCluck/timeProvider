import timeProvider from '../../timeProvider.js';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

// Patches this worker's own globals and makes it the clock authority for the
// whole scope. Every controlled page in sync mode reads from this anchor.
//
// Note this runs again whenever the browser restarts a terminated worker, which
// resets the shared clock to the start date. See the README.
timeProvider.activate('2014-06-07T00:00:00Z', 1, undefined, { sync: 'host' });
