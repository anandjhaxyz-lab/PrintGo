'use strict';

const { buildSocketClientOptions } = require('../src/socketClientConfig');

describe('Socket.IO client connection policy', () => {
  test('starts with polling and upgrades to WebSocket with bounded reconnect backoff', () => {
    const options = buildSocketClientOptions('machine-key-test');
    expect(options.transports).toEqual(['polling', 'websocket']);
    expect(options.upgrade).toBe(true);
    expect(options.reconnection).toBe(true);
    expect(options.reconnectionAttempts).toBe(Infinity);
    expect(options.reconnectionDelay).toBe(1000);
    expect(options.reconnectionDelayMax).toBe(30000);
    expect(options.randomizationFactor).toBe(0.5);
    expect(options.timeout).toBe(20000);
    expect(options.auth).toEqual({ machineKey: 'machine-key-test' });
  });
});