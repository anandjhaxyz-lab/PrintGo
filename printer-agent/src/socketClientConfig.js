'use strict';

const buildSocketClientOptions = (machineKey) => ({
  // Begin with HTTP long-polling and upgrade to WebSocket when available.
  transports: ['polling', 'websocket'],
  upgrade: true,
  reconnection: true,
  reconnectionAttempts: Infinity,
  reconnectionDelay: 1000,
  reconnectionDelayMax: 30000,
  randomizationFactor: 0.5,
  timeout: 20000,
  auth: { machineKey }
});

module.exports = { buildSocketClientOptions };