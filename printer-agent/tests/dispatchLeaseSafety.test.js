const { PrinterDispatchAuthorizer } = require('../src/dispatchAuthorization');

function createSocket() {
  const handlers = new Map();

  return {
    handlers,
    emitted: [],
    connected: true,

    on(event, callback) {
      handlers.set(event, callback);
    },

    off(event, callback) {
      if (handlers.get(event) === callback) {
        handlers.delete(event);
      }
    },

    emit(event, payload) {
      this.emitted.push({ event, payload });
    },

    receive(event, payload) {
      const handler = handlers.get(event);
      if (handler) handler(payload);
    }
  };
}

describe('PrinterDispatchAuthorizer lease safety regressions', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  test('marks renewal failed when backend ACK does not arrive before timeout', () => {
    jest.useFakeTimers();

    const socket = createSocket();
    const authorizer = new PrinterDispatchAuthorizer(socket, {
      renewalAckTimeoutMs: 500
    });

    const input = {
      jobId: 'JOB_ACK_TIMEOUT',
      printerDeviceId: 'device-epson',
      windowsPrinterName: 'Epson L6460'
    };

    const stopRenewal = authorizer.startLeaseRenewal(
      {
        requestId: 'req-ack-timeout',
        leaseExpiresAt: '2026-11-29T13:00:00Z'
      },
      input,
      1000
    );

    const state = authorizer.activeRenewals.get('req-ack-timeout');

    jest.advanceTimersByTime(1000);

    expect(socket.emitted.filter(
      entry => entry.event === 'printer_device_dispatch_lease_renewal'
    )).toHaveLength(1);

    jest.advanceTimersByTime(501);

    expect(state.renewed).toBe(false);
    expect(state.lastError).toBe('RENEWAL_ACK_TIMEOUT');

    stopRenewal();
    authorizer.close();
  });

  test('does not resume an active lease renewal after disconnect and reconnect', () => {
    jest.useFakeTimers();

    const socket = createSocket();
    const authorizer = new PrinterDispatchAuthorizer(socket);

    const input = {
      jobId: 'JOB_DISCONNECT_RENEWAL',
      printerDeviceId: 'device-epson',
      windowsPrinterName: 'Epson L6460'
    };

    const stopRenewal = authorizer.startLeaseRenewal(
      {
        requestId: 'req-disconnect-renewal',
        leaseExpiresAt: '2026-11-29T13:00:00Z'
      },
      input,
      1000
    );

    const state = authorizer.activeRenewals.get('req-disconnect-renewal');

    jest.advanceTimersByTime(1000);

    expect(socket.emitted.filter(
      entry => entry.event === 'printer_device_dispatch_lease_renewal'
    )).toHaveLength(1);

    socket.connected = false;
    socket.receive('disconnect');

    expect(state.renewed).toBe(false);
    expect(state.lastError).toBe('AGENT_DISCONNECTED');

    jest.advanceTimersByTime(1000);
    socket.connected = true;
    jest.advanceTimersByTime(2000);

    expect(socket.emitted.filter(
      entry => entry.event === 'printer_device_dispatch_lease_renewal'
    )).toHaveLength(1);

    stopRenewal();
    authorizer.close();
  });
});
