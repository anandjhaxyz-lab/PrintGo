const {
  execWindowsCommand,
  getWindowsCommandQueueState
} = require('../src/windowsCommandQueue');

describe('windowsCommandQueue', () => {
  afterEach(() => {
    expect(getWindowsCommandQueueState().active).toBe(0);
    expect(getWindowsCommandQueueState().queued).toBe(0);
  });

  test('serializes PowerShell commands globally and starts the next command after completion', async () => {
    const callbacks = [];
    const started = [];
    const execFile = jest.fn((command, args, options, callback) => {
      started.push(args[0]);
      callbacks.push(callback);
      return { kill: jest.fn() };
    });

    const first = jest.fn();
    const second = jest.fn();

    execWindowsCommand(execFile, 'powershell.exe', ['first'], {}, first);
    execWindowsCommand(execFile, 'powershell.exe', ['second'], {}, second);

    expect(execFile).toHaveBeenCalledTimes(1);
    expect(getWindowsCommandQueueState()).toMatchObject({ active: 1, queued: 1, maxConcurrent: 1 });

    callbacks[0](null, 'one', '');
    expect(first).toHaveBeenCalledWith(null, 'one', '');
    expect(execFile).toHaveBeenCalledTimes(2);
    expect(started).toEqual(['first', 'second']);

    callbacks[1](null, 'two', '');
    expect(second).toHaveBeenCalledWith(null, 'two', '');
    expect(getWindowsCommandQueueState()).toMatchObject({ active: 0, queued: 0 });
  });

  test('releases the global slot after a command fails', () => {
    const callbacks = [];
    const execFile = jest.fn((command, args, options, callback) => {
      callbacks.push(callback);
      return null;
    });
    const first = jest.fn();
    const second = jest.fn();

    execWindowsCommand(execFile, 'powershell.exe', ['first'], {}, first);
    execWindowsCommand(execFile, 'powershell.exe', ['second'], {}, second);

    callbacks[0](Object.assign(new Error('process failed'), { code: 'EFAIL' }));
    expect(first).toHaveBeenCalledWith(expect.objectContaining({ code: 'EFAIL' }), undefined, undefined);
    expect(execFile).toHaveBeenCalledTimes(2);

    callbacks[1](null, 'ok', '');
    expect(second).toHaveBeenCalledWith(null, 'ok', '');
    expect(getWindowsCommandQueueState()).toMatchObject({ active: 0, queued: 0 });
  });

  test('reports queue wait and command execution durations separately', () => {
    jest.useFakeTimers();
    try {
      const callbacks = [];
      const metrics = [];
      const execFile = jest.fn((command, args, options, callback) => {
        callbacks.push(callback);
        return null;
      });

      execWindowsCommand(execFile, 'powershell.exe', ['first'], {}, jest.fn(), {
        label: 'first-command',
        onMetrics: (entry) => metrics.push(entry)
      });
      execWindowsCommand(execFile, 'powershell.exe', ['second'], {}, jest.fn(), {
        label: 'second-command',
        onMetrics: (entry) => metrics.push(entry)
      });

      jest.advanceTimersByTime(125);
      callbacks[0](null, 'first', '');
      jest.advanceTimersByTime(75);
      callbacks[1](null, 'second', '');

      expect(metrics).toEqual([
        expect.objectContaining({
          label: 'first-command',
          queueWaitMs: 0,
          executionMs: 125,
          outcome: 'success'
        }),
        expect.objectContaining({
          label: 'second-command',
          queueWaitMs: 125,
          executionMs: 75,
          outcome: 'success'
        })
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  test('does not serialize non-PowerShell commands', () => {
    const execFile = jest.fn((command, args, options, callback) => {
      callback(null, 'ok', '');
      return null;
    });
    const callback = jest.fn();

    execWindowsCommand(execFile, 'lpstat', ['-p', 'Printer'], {}, callback);

    expect(execFile).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith(null, 'ok', '');
    expect(getWindowsCommandQueueState()).toMatchObject({ active: 0, queued: 0 });
  });
});
