const setupSockets = require('../src/socket');
const prisma = require('../src/utils/prisma');

describe('printer socket disconnect availability guard', () => {
  let connectionHandler;
  let emitted;
  let mockIo;
  let machineLookup;
  let machineUpdate;
  let jobLookup;

  const machine = {
    id: 'machine-disconnect-guard',
    name: 'Disconnect Guard Test Machine',
    location: 'Test',
    printerModel: 'Test Printer',
    companyId: 'company-test',
    status: 'ACTIVE',
    lastOnline: new Date(),
    printerStatuses: [],
    printerDevices: []
  };

  const createPrinterSocket = () => {
    const handlers = {};
    const socket = {
      id: 'old-printer-socket',
      userType: 'printer',
      machineId: machine.id,
      machineName: machine.name,
      companyId: machine.companyId,
      join: jest.fn(),
      emit: jest.fn(),
      on: jest.fn((event, handler) => {
        handlers[event] = handler;
      })
    };
    return { socket, handlers };
  };

  beforeEach(() => {
    emitted = [];
    connectionHandler = null;

    machineLookup = jest.spyOn(prisma.machine, 'findUnique').mockResolvedValue(machine);
    machineUpdate = jest.spyOn(prisma.machine, 'update').mockResolvedValue(machine);
    jobLookup = jest.spyOn(prisma.printJob, 'findMany').mockResolvedValue([]);

    mockIo = {
      use: jest.fn(),
      on: jest.fn((event, handler) => {
        if (event === 'connection') connectionHandler = handler;
      }),
      to: jest.fn((room) => ({
        emit: jest.fn((event, payload) => emitted.push({ room, event, payload }))
      })),
      in: jest.fn()
    };
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  async function disconnectWith(activeSocketsPromise) {
    mockIo.in.mockReturnValue({ fetchSockets: jest.fn(() => activeSocketsPromise) });
    setupSockets(mockIo);

    const { socket, handlers } = createPrinterSocket();
    connectionHandler(socket);

    await handlers.disconnect('ping timeout');
    return socket;
  }

  test('does not broadcast OFFLINE when a replacement Agent socket is still connected', async () => {
    await disconnectWith(Promise.resolve([
      {
        id: 'replacement-printer-socket',
        data: {
          userType: 'printer',
          machineId: machine.id
        }
      }
    ]));

    const offlineEvents = emitted.filter(({ event, payload }) =>
      event === 'printer_status_update' &&
      payload?.machineId === machine.id &&
      payload?.status === 'AGENT_OFFLINE'
    );

    expect(mockIo.in).toHaveBeenCalledWith(`machine_${machine.id}`);
    expect(offlineEvents).toHaveLength(0);
    expect(prisma.machine.update).not.toHaveBeenCalled();
  });

  test('broadcasts OFFLINE when the disconnecting Agent was the last active printer socket', async () => {
    await disconnectWith(Promise.resolve([]));

    const offlineEvents = emitted.filter(({ event, payload }) =>
      event === 'printer_status_update' &&
      payload?.machineId === machine.id &&
      payload?.status === 'AGENT_OFFLINE'
    );

    expect(offlineEvents.length).toBeGreaterThan(0);
    expect(prisma.machine.update).not.toHaveBeenCalled();
  });

  test('does not treat customer session sockets in the shared machine room as active Agents', async () => {
    await disconnectWith(Promise.resolve([
      {
        id: 'customer-session-socket',
        data: {
          userType: 'session',
          machineId: machine.id
        }
      }
    ]));

    const offlineEvents = emitted.filter(({ event, payload }) =>
      event === 'printer_status_update' &&
      payload?.machineId === machine.id &&
      payload?.status === 'AGENT_OFFLINE'
    );

    expect(offlineEvents.length).toBeGreaterThan(0);
  });

  test('rechecks after the grace period when a replacement Agent connects during disconnect handling', async () => {
    let lookupCount = 0;
    mockIo.in.mockImplementation(() => ({
      fetchSockets: jest.fn(async () => {
        lookupCount += 1;
        if (lookupCount === 1) return [];
        return [{
          id: 'late-replacement-printer-socket',
          data: { userType: 'printer', machineId: machine.id }
        }];
      })
    }));
    setupSockets(mockIo);

    const { socket, handlers } = createPrinterSocket();
    connectionHandler(socket);
    await handlers.disconnect('ping timeout');

    const offlineEvents = emitted.filter(({ event, payload }) =>
      event === 'printer_status_update' &&
      payload?.machineId === machine.id &&
      payload?.status === 'AGENT_OFFLINE'
    );

    expect(lookupCount).toBe(2);
    expect(offlineEvents).toHaveLength(0);
    expect(prisma.machine.update).not.toHaveBeenCalled();
  });

  test('fails safe and does not broadcast OFFLINE when adapter socket lookup fails', async () => {
    await disconnectWith(Promise.reject(new Error('adapter unavailable')));

    const offlineEvents = emitted.filter(({ event, payload }) =>
      event === 'printer_status_update' &&
      payload?.machineId === machine.id &&
      payload?.status === 'AGENT_OFFLINE'
    );

    expect(offlineEvents).toHaveLength(0);
    expect(prisma.machine.update).not.toHaveBeenCalled();
  });
});
