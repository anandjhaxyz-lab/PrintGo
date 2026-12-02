const crypto = require('crypto');

class PrinterDispatchAuthorizationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PrinterDispatchAuthorizationError';
    this.code = code;
  }
}

/**
 * Obtains a fresh, job-specific backend decision immediately before the Agent
 * writes durable dispatch intent and calls the local Windows print driver.
 * Any denial, timeout, disconnect or identity mismatch must block submission.
 */
class PrinterDispatchAuthorizer {
  constructor(socket, options = {}) {
    if (!socket || typeof socket.on !== 'function' || typeof socket.emit !== 'function') {
      throw new PrinterDispatchAuthorizationError(
        'INVALID_SOCKET',
        'An authenticated Socket.IO client is required for dispatch authorization.'
      );
    }
    this.socket = socket;
    this.timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : 10000;
    this.renewalAckTimeoutMs = Number.isInteger(options.renewalAckTimeoutMs) && options.renewalAckTimeoutMs > 0
      ? options.renewalAckTimeoutMs
      : 10000;
    this.requestIdFactory = typeof options.requestIdFactory === 'function'
      ? options.requestIdFactory
      : () => crypto.randomUUID();
    this.pending = new Map();
    this.activeRenewals = new Map();
    this.closed = false;

    this.onResult = (payload) => this.handleResult(payload);
    this.onRenewalResult = (payload) => this.handleRenewalResult(payload);
    this.onDisconnect = () => {
      this.rejectAll('Agent disconnected during dispatch authorization.');
      this.invalidateAllRenewals('AGENT_DISCONNECTED');
    };
    socket.on('printer_device_dispatch_authorization_result', this.onResult);
    socket.on('printer_device_dispatch_lease_renewal_result', this.onRenewalResult);
    socket.on('disconnect', this.onDisconnect);
  }

  authorize(input = {}) {
    if (this.closed) {
      return Promise.reject(new PrinterDispatchAuthorizationError(
        'AUTHORIZER_CLOSED',
        'Dispatch authorization client is closed.'
      ));
    }

    const jobId = typeof input.jobId === 'string' ? input.jobId : '';
    const printerDeviceId = typeof input.printerDeviceId === 'string' ? input.printerDeviceId : '';
    const windowsPrinterName = typeof input.windowsPrinterName === 'string' ? input.windowsPrinterName.trim() : '';
    if (
      !/^[A-Za-z0-9_-]{1,128}$/.test(jobId) ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(printerDeviceId) ||
      !windowsPrinterName ||
      windowsPrinterName.length > 256 ||
      /[\u0000-\u001f\u007f]/.test(windowsPrinterName)
    ) {
      return Promise.reject(new PrinterDispatchAuthorizationError(
        'INVALID_DISPATCH_REQUEST',
        'Dispatch authorization request contains an invalid job, device or Windows queue identity.'
      ));
    }

    const requestId = this.requestIdFactory();
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(requestId) || this.pending.has(requestId)) {
      return Promise.reject(new PrinterDispatchAuthorizationError(
        'INVALID_REQUEST_ID',
        'Dispatch authorization request ID is invalid or already in use.'
      ));
    }

    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new PrinterDispatchAuthorizationError(
          'AUTHORIZATION_TIMEOUT',
          'Backend dispatch authorization timed out. Physical submission was blocked.'
        ));
      }, this.timeoutMs);

      this.pending.set(requestId, {
        jobId,
        printerDeviceId,
        windowsPrinterName,
        resolve,
        reject,
        timeoutId
      });

      try {
        this.socket.emit('printer_device_dispatch_authorization_request', {
          requestId,
          jobId,
          printerDeviceId,
          windowsPrinterName
        });
      } catch (error) {
        clearTimeout(timeoutId);
        this.pending.delete(requestId);
        reject(new PrinterDispatchAuthorizationError(
          'AUTHORIZATION_SEND_FAILED',
          `Could not request backend dispatch authorization: ${error.message}`
        ));
      }
    });
  }

  startLeaseRenewal(authorization, input = {}, intervalMs = 25000) {
    const requestId = typeof authorization?.requestId === 'string' ? authorization.requestId : '';
    const jobId = typeof input.jobId === 'string' ? input.jobId : '';
    const printerDeviceId = typeof input.printerDeviceId === 'string' ? input.printerDeviceId : '';
    const windowsPrinterName = typeof input.windowsPrinterName === 'string' ? input.windowsPrinterName.trim() : '';
    if (
      !/^[A-Za-z0-9_-]{1,128}$/.test(requestId) ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(jobId) ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(printerDeviceId) ||
      !windowsPrinterName
    ) {
      throw new PrinterDispatchAuthorizationError(
        'INVALID_LEASE_IDENTITY',
        'A valid dispatch authorization and exact job/device/queue identity are required to renew a lease.'
      );
    }

    const payload = { requestId, jobId, printerDeviceId, windowsPrinterName };
    const renewalState = {
      requestId,
      jobId,
      printerDeviceId,
      windowsPrinterName,
      lastSentAt: null,
      lastAckAt: null,
      lastExpiresAt: authorization?.leaseExpiresAt || null,
      renewed: true,
      hadFailure: false,
      lastError: null,
      timer: null,
      ackTimeoutId: null,
      invalidated: false
    };
    this.activeRenewals.set(requestId, renewalState);

    renewalState.timer = setInterval(() => {
      if (
        this.closed ||
        renewalState.invalidated ||
        this.socket.connected === false
      ) return;

      renewalState.lastSentAt = Date.now();

      try {
        this.socket.emit('printer_device_dispatch_lease_renewal', payload);
        if (!renewalState.ackTimeoutId) {
          renewalState.ackTimeoutId = setTimeout(() => {
            renewalState.ackTimeoutId = null;
            renewalState.renewed = false;
            renewalState.hadFailure = true;
            renewalState.lastError = 'RENEWAL_ACK_TIMEOUT';
          }, this.renewalAckTimeoutMs);
        }
        if (typeof renewalState.ackTimeoutId.unref === 'function') {
          renewalState.ackTimeoutId.unref();
        }
      } catch (error) {
        renewalState.renewed = false;
        renewalState.hadFailure = true;
        renewalState.lastError = 'RENEWAL_SEND_FAILED';
      }
    }, intervalMs);
    if (typeof renewalState.timer.unref === 'function') renewalState.timer.unref();

    return () => {
      if (renewalState.timer) clearInterval(renewalState.timer);
      if (renewalState.ackTimeoutId) clearTimeout(renewalState.ackTimeoutId);
      renewalState.timer = null;
      renewalState.ackTimeoutId = null;
      this.activeRenewals.delete(requestId);
    };
  }

  handleRenewalResult(payload) {
    const requestId = typeof payload?.requestId === 'string' ? payload.requestId : '';
    const renewalState = this.activeRenewals.get(requestId);
    if (!renewalState || renewalState.invalidated) return;

    if (renewalState.ackTimeoutId) {
      clearTimeout(renewalState.ackTimeoutId);
      renewalState.ackTimeoutId = null;
    }

    if (
      payload.jobId !== renewalState.jobId ||
      payload.printerDeviceId !== renewalState.printerDeviceId ||
      payload.windowsPrinterName !== renewalState.windowsPrinterName ||
      (renewalState.leaseId && payload.leaseId && payload.leaseId !== renewalState.leaseId)
    ) {
      this.invalidateRenewal(renewalState, 'IDENTITY_MISMATCH');
      return;
    }

    const isExpired = renewalState.lastExpiresAt && Date.now() > new Date(renewalState.lastExpiresAt).getTime();
    if (isExpired) {
      this.invalidateRenewal(renewalState, 'LEASE_EXPIRED');
      return;
    }

    renewalState.lastAckAt = Date.now();
    if (payload.renewed === true) {
      renewalState.renewed = true;
      renewalState.lastExpiresAt = payload.expiresAt || null;
      renewalState.leaseId = payload.leaseId || null;
      renewalState.lastError = null;
    } else {
      renewalState.renewed = false;
      renewalState.hadFailure = true;
      renewalState.lastError = typeof payload.code === 'string'
        ? payload.code
        : 'RENEWAL_DENIED';
    }
  }

  getLeaseRenewalStatus(authorization) {
    const requestId = typeof authorization?.requestId === 'string' ? authorization.requestId : '';
    const state = this.activeRenewals.get(requestId);
    if (!state) {
      return { active: false, renewed: false, hadFailure: true, invalidated: true, lastError: 'RENEWAL_STATE_UNAVAILABLE' };
    }
    return {
      active: true,
      renewed: state.renewed === true,
      hadFailure: state.hadFailure === true,
      invalidated: state.invalidated === true,
      lastError: state.lastError || null
    };
  }

  invalidateRenewal(renewalState, code) {
    if (!renewalState) return;
    renewalState.renewed = false;
    renewalState.hadFailure = true;
    renewalState.lastError = code;
    renewalState.invalidated = true;

    if (renewalState.timer) {
      clearInterval(renewalState.timer);
      renewalState.timer = null;
    }
    if (renewalState.ackTimeoutId) {
      clearTimeout(renewalState.ackTimeoutId);
      renewalState.ackTimeoutId = null;
    }
  }

  invalidateAllRenewals(code) {
    for (const renewalState of this.activeRenewals.values()) {
      this.invalidateRenewal(renewalState, code);
    }
  }

  releaseLease(authorization, input = {}) {
    const requestId = typeof authorization?.requestId === 'string' ? authorization.requestId : '';
    const jobId = typeof input.jobId === 'string' ? input.jobId : '';
    const printerDeviceId = typeof input.printerDeviceId === 'string' ? input.printerDeviceId : '';
    const windowsPrinterName = typeof input.windowsPrinterName === 'string' ? input.windowsPrinterName.trim() : '';
    if (
      !/^[A-Za-z0-9_-]{1,128}$/.test(requestId) ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(jobId) ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(printerDeviceId) ||
      !windowsPrinterName
    ) {
      throw new PrinterDispatchAuthorizationError(
        'INVALID_LEASE_IDENTITY',
        'A valid dispatch authorization and exact job/device/queue identity are required to release a lease.'
      );
    }

    const renewalState = this.activeRenewals.get(requestId);
    if (renewalState) this.invalidateRenewal(renewalState, 'LEASE_RELEASED');
    this.activeRenewals.delete(requestId);

    if (!this.closed && this.socket.connected !== false) {
      this.socket.emit('printer_device_dispatch_lease_release', {
        requestId,
        jobId,
        printerDeviceId,
        windowsPrinterName
      });
      return true;
    }
    return false;
  }

  handleResult(payload) {
    const requestId = typeof payload?.requestId === 'string' ? payload.requestId : '';
    const pending = this.pending.get(requestId);
    if (!pending) return;

    clearTimeout(pending.timeoutId);
    this.pending.delete(requestId);

    if (payload.allowed !== true) {
      pending.reject(new PrinterDispatchAuthorizationError(
        typeof payload.code === 'string' ? payload.code : 'DISPATCH_DENIED',
        `Backend denied physical dispatch: ${payload.code || 'DISPATCH_DENIED'}.`
      ));
      return;
    }

    if (
      payload.jobId !== pending.jobId ||
      payload.printerDeviceId !== pending.printerDeviceId ||
      payload.windowsPrinterName !== pending.windowsPrinterName
    ) {
      pending.reject(new PrinterDispatchAuthorizationError(
        'AUTHORIZATION_IDENTITY_MISMATCH',
        'Backend dispatch authorization identity does not match the pending job/device/queue request.'
      ));
      return;
    }

    pending.resolve(payload);
  }

  rejectAll(message) {
    for (const [requestId, pending] of this.pending.entries()) {
      clearTimeout(pending.timeoutId);
      this.pending.delete(requestId);
      pending.reject(new PrinterDispatchAuthorizationError('AGENT_DISCONNECTED', message));
    }
  }

  close() {
    this.closed = true;
    this.invalidateAllRenewals('AUTHORIZER_CLOSED');
    this.activeRenewals.clear();
    this.rejectAll('Dispatch authorization client closed.');
    if (typeof this.socket.off === 'function') {
      this.socket.off('printer_device_dispatch_authorization_result', this.onResult);
      this.socket.off('printer_device_dispatch_lease_renewal_result', this.onRenewalResult);
      this.socket.off('disconnect', this.onDisconnect);
    }
  }
}

module.exports = { PrinterDispatchAuthorizer, PrinterDispatchAuthorizationError };
