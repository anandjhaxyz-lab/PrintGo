const machinesService = require('./machines.service');
const prisma = require('../../utils/prisma');
const { DEFAULT_PAYMENT_MODE } = require('../../constants/paymentModes');

const getMachines = async (req, res, next) => {
  try {
    const machines = await machinesService.getMachines(req.user);
    res.json({ success: true, machines });
  } catch (error) {
    next(error);
  }
};

const createMachine = async (req, res, next) => {
  try {
    const machine = await machinesService.createMachine(req.body);
    res.json({ success: true, machine });
  } catch (error) {
    next(error);
  }
};

const updateMachine = async (req, res, next) => {
  try {
    const { status } = req.body;
    const machine = await machinesService.updateMachineStatus(req.params.id, status, req.app.get('io'), req.user);
    res.json({ success: true, machine });
  } catch (error) {
    next(error);
  }
};

const getMyMachines = async (req, res, next) => {
  try {
    if (!req.user.companyId) {
      return res.status(403).json({ success: false, error: 'No company linked to this user' });
    }
    const machines = await machinesService.getMachinesByCompany(req.user.companyId);
    // Flatten jobs for dashboard
    const allJobs = machines.flatMap(m => m.printJobs).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    res.json({ success: true, machines, jobs: allJobs });
  } catch (error) {
    next(error);
  }
};

const getAgentVersion = async (req, res, next) => {
  try {
    // In a real enterprise system, this hash would be stored in the DB and configurable by SuperAdmins
    // Hardcoding a secure default pinned hash for the OTA updater
    const PINNED_HASH = process.env.AGENT_PINNED_HASH || 'main'; // Defaulting to main if not explicitly pinned via env
    res.json({ success: true, hash: PINNED_HASH });
  } catch (error) {
    next(error);
  }
};

const getPublicKey = async (req, res, next) => {
  try {
    const machine = await prisma.machine.findUnique({
      where: { id: req.params.id },
      select: { publicKey: true }
    });
    if (!machine || !machine.publicKey) {
      return res.status(404).json({ success: false, error: 'Public key not available for this machine' });
    }
    res.json({ success: true, publicKey: machine.publicKey });
  } catch (error) {
    next(error);
  }
};

const setAdSuppression = async (req, res, next) => {
  try {
    const adSuppressionService = require('../../services/adSuppression.service');
    const result = await adSuppressionService.setAdSuppression(
      req.params.id,
      req.body,
      req.user,
      req.ip
    );
    res.json(result);
  } catch (error) {
    next(error);
  }
};

const cancelAdSuppression = async (req, res, next) => {
  try {
    const adSuppressionService = require('../../services/adSuppression.service');
    const result = await adSuppressionService.cancelAdSuppression(
      req.params.id,
      req.user,
      req.ip
    );
    res.json(result);
  } catch (error) {
    next(error);
  }
};

const getAdSuppressionStatus = async (req, res, next) => {
  try {
    const adSuppressionService = require('../../services/adSuppression.service');
    const result = await adSuppressionService.getAdSuppressionStatus(
      req.params.id,
      req.user
    );
    res.json(result);
  } catch (error) {
    next(error);
  }
};

const updatePaymentMode = async (req, res, next) => {
  try {
    const { paymentMode } = req.body;
    const machine = await machinesService.updateMachinePaymentMode(
      req.params.id,
      paymentMode,
      req.user,
      req.app.get('io')
    );
    res.json({ success: true, machine, paymentMode: machine.paymentMode });
  } catch (error) {
    next(error);
  }
};

const getPaymentMode = async (req, res, next) => {
  try {
    const machine = await machinesService.getMachineById(req.params.id, req.user);
    const capabilities = machinesService.getPaymentModeCapabilities();
    res.json({
      success: true,
      machineId: machine.id,
      paymentMode: machine.paymentMode || DEFAULT_PAYMENT_MODE,
      capabilities
    });
  } catch (error) {
    next(error);
  }
};

const issueEnrollmentChallenge = async (req, res, next) => {
  try {
    const result = await machinesService.issueEnrollmentChallenge({
      machine: req.machine,
      payload: req.body,
      clientIp: req.ip
    });
    res.status(201).json(result);
  } catch (error) {
    next(error);
  }
};

const enrollInstallationKey = async (req, res, next) => {
  try {
    const result = await machinesService.enrollInstallationKey({
      machine: req.machine,
      payload: req.body,
      clientIp: req.ip
    });
    res.status(result.status === 'ALREADY_ENROLLED' ? 200 : 201).json(result);
  } catch (error) {
    next(error);
  }
};

const getInstallationKey = async (req, res, next) => {
  try {
    const status = await machinesService.getInstallationKeyStatus(req.params.id);
    res.json({ success: true, ...status });
  } catch (error) {
    next(error);
  }
};

const rotateMachineKey = async (req, res, next) => {
  try {
    const result = await machinesService.rotateMachineKey(
      req.params.id,
      req.body.reason,
      req.user,
      req.app.get('io'),
      req.ip
    );
    res.status(200).json({
      success: true,
      machine: result.machine,
      machineKey: result.machineKey,
      message: 'Machine key rotated. Update the physical agent .env with the new machineKey; previous agent sessions have been disconnected.'
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getMachines,
  createMachine,
  updateMachine,
  getMyMachines,
  getAgentVersion,
  getPublicKey,
  setAdSuppression,
  cancelAdSuppression,
  getAdSuppressionStatus,
  updatePaymentMode,
  getPaymentMode,
  issueEnrollmentChallenge,
  enrollInstallationKey,
  getInstallationKey,
  rotateMachineKey
};
