const express = require('express');
const fs = require('fs');
const path = require('path');
const { authenticateToken, requireEditor } = require('../middleware/auth');

const router = express.Router();
const DATA_DIR = path.join(__dirname, '../../data');
const STATE_FILE = path.join(DATA_DIR, 'site-settings.json');

function readSettings() {
  try {
    if (!fs.existsSync(STATE_FILE)) return {};
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return {};
  }
}

// GET /api/settings - public site settings
router.get('/', (req, res) => {
  try {
    res.json({ success: true, data: readSettings() });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Failed to fetch settings' });
  }
});

// PUT /api/settings - update site settings (editor/admin only)
router.put('/', authenticateToken, requireEditor, (req, res) => {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const merged = { ...readSettings(), ...(req.body || {}), updatedAt: new Date().toISOString() };
    fs.writeFileSync(STATE_FILE, JSON.stringify(merged, null, 2), 'utf8');
    res.json({ success: true, data: merged });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Failed to save settings' });
  }
});

// POST /api/settings - same as PUT (creation fallback)
router.post('/', authenticateToken, requireEditor, (req, res) => {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const merged = { ...readSettings(), ...(req.body || {}), updatedAt: new Date().toISOString() };
    fs.writeFileSync(STATE_FILE, JSON.stringify(merged, null, 2), 'utf8');
    res.json({ success: true, data: merged });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Failed to save settings' });
  }
});

module.exports = router;
