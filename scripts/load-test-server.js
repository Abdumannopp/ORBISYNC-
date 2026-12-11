// Starts server.js for scripts/load-test-local.js and lets the load test record a CPU profile of it on request
// (messages "profile:start" and "profile:stop" over the IPC channel). Not meant to be run by hand.
const fs = require('node:fs');
const inspector = require('node:inspector');
const path = require('node:path');

const session = new inspector.Session();
session.connect();
const post = (method, params = {}) => new Promise((resolve, reject) => session.post(method, params, (error, result) => (error ? reject(error) : resolve(result))));

process.on('message', async (message) => {
  try {
    if (message?.type === 'profile:start') {
      await post('Profiler.enable');
      await post('Profiler.setSamplingInterval', { interval: 1000 });
      await post('Profiler.start');
      process.send({ type: 'profile:started' });
    } else if (message?.type === 'profile:stop') {
      const { profile } = await post('Profiler.stop');
      fs.writeFileSync(message.file, JSON.stringify(profile));
      process.send({ type: 'profile:stopped', file: message.file });
    }
  } catch (error) {
    process.send({ type: 'profile:error', message: error.message });
  }
});
process.on('SIGTERM', () => process.exit(0));

require(path.join(__dirname, '..', 'server.js')).startServer();
