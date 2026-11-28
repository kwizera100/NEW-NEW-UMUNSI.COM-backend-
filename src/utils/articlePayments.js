const fs = require('fs');
const path = require('path');

const dataFilePath = path.join(__dirname, '../../data/article-payments.json');

const ensureFile = () => {
  const dir = path.dirname(dataFilePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(dataFilePath)) {
    fs.writeFileSync(dataFilePath, JSON.stringify({ payments: {} }, null, 2), 'utf8');
  }
};

const loadPayments = () => {
  ensureFile();
  try {
    const raw = fs.readFileSync(dataFilePath, 'utf8');
    return JSON.parse(raw || '{}').payments || {};
  } catch {
    return {};
  }
};

const savePayments = (payments) => {
  ensureFile();
  fs.writeFileSync(dataFilePath, JSON.stringify({ payments, updatedAt: new Date().toISOString() }, null, 2), 'utf8');
};

const createPayment = ({ referenceId, postId, msisdn, amount }) => {
  const payments = loadPayments();
  payments[referenceId] = {
    referenceId,
    postId,
    msisdn,
    amount,
    status: 'PENDING',
    createdAt: new Date().toISOString(),
    paidAt: null,
  };
  savePayments(payments);
  return payments[referenceId];
};

const getPayment = (referenceId) => {
  return loadPayments()[referenceId] || null;
};

const updatePaymentStatus = (referenceId, status) => {
  const payments = loadPayments();
  if (!payments[referenceId]) return null;
  payments[referenceId].status = status;
  if (status === 'SUCCESS') payments[referenceId].paidAt = new Date().toISOString();
  savePayments(payments);
  return payments[referenceId];
};

const isPaidForPost = (referenceId, postId) => {
  const p = getPayment(referenceId);
  return Boolean(p && p.postId === postId && p.status === 'SUCCESS');
};

const attachUser = (referenceId, user) => {
  const payments = loadPayments();
  if (!payments[referenceId]) return null;
  payments[referenceId].userId = user.userId;
  payments[referenceId].userEmail = user.email;
  savePayments(payments);
  return payments[referenceId];
};

module.exports = { createPayment, getPayment, updatePaymentStatus, isPaidForPost, attachUser };
