const jwt = require('jsonwebtoken');
const prisma = require('../utils/prisma');
const AppError = require('../utils/AppError');

const fileAuth = async (req, res, next) => {
  try {
    const hasMachineKeyHeader = Object.prototype.hasOwnProperty.call(req.headers || {}, 'x-machine-key');
    if (hasMachineKeyHeader) {
      const machineKey = req.headers['x-machine-key'];
      if (typeof machineKey !== 'string' || !machineKey.trim()) {
        return next(new AppError('Unauthorized access to files', 401));
      }
      const machine = await prisma.machine.findUnique({ where: { machineKey } });
      if (!machine || machine.status === 'SUSPENDED' || ['REVOKED', 'REPLACED'].includes(machine.installationKeyStatus)) {
        return next(new AppError('Unauthorized access to files', 401));
      }
      req.machine = machine;
      return next();
    }
    let token;
    if (req.headers?.authorization && req.headers.authorization.startsWith('Bearer')) {
      token = req.headers.authorization.split(' ')[1];
    } else if (req.cookies?.jwt) {
      token = req.cookies.jwt;
    }
    if (token) {
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      if (decoded.type === 'session') {
        req.session = { sessionId: decoded.sessionId, machineId: decoded.machineId };
        return next();
      }
      const user = await prisma.user.findUnique({ where: { id: decoded.id } });
      if (user) {
        req.user = user;
        return next();
      }
    }
    return next(new AppError('Unauthorized access to files', 401));
  } catch (err) {
    return next(new AppError('Unauthorized access to files', 401));
  }
};

module.exports = { fileAuth };
