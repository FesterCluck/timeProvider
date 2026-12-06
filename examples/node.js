import timeProvider from '../timeProvider.js';

const stamp = (label, value) => console.log(label.padEnd(22), value);

stamp('real time:', new Date().toISOString());

timeProvider.activate('2014-06-07T00:00:00Z', 60);

// Nothing below is written against the timeProvider API — these are the plain globals.
stamp('new Date():', new Date().toISOString());
stamp('Date.now():', Date.now());
stamp('instanceof Date:', new Date() instanceof Date);

// A one minute timeout, fired instantly by moving the clock instead of waiting.
setTimeout(() => stamp('timeout fired:', new Date().toISOString()), 60_000);
timeProvider.advanceTime(60_000);

// The clock also runs on its own. Back at 1x, a fake second is a real second,
// so this waits ~3 real seconds and the tick function fires ~3 times.
timeProvider.setSpeed(1);
timeProvider.addTickFunction('heartbeat', () => stamp('tick:', new Date().toISOString()));
await new Promise((resolve) => setTimeout(resolve, 3_000));

timeProvider.deactivate();
stamp('restored:', new Date().toISOString());
