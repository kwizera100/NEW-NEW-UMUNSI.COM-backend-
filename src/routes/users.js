const express = require('express');
const { body, validationResult } = require('express-validator');
const { authenticateToken, requireAdmin, requireEditor } = require('../middleware/auth');
const userController = require('../controllers/userController');
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();
const router = express.Router();

// Validation middleware
const validateUser = [
  body('username').optional().trim().isLength({ min: 3, max: 50 }).withMessage('Username must be between 3 and 50 characters'),
  body('email').optional().isEmail().normalizeEmail().withMessage('Must be a valid email address'),
  body('password').optional().isLength({ min: 6 }).withMessage('Password must be at least 6 characters'),
  body('firstName').optional().trim().isLength({ min: 1, max: 100 }).withMessage('First name must be between 1 and 100 characters'),
  body('lastName').optional().trim().isLength({ min: 1, max: 100 }).withMessage('Last name must be between 1 and 100 characters'),
  body('role').optional().isIn(['ADMIN', 'EDITOR', 'AUTHOR', 'USER']).withMessage('Role must be ADMIN, EDITOR, AUTHOR, or USER'),
  body('bio').optional().trim().isLength({ max: 2000 }).withMessage('Bio must be less than 2000 characters'),
  body('profileUrl').optional({ nullable: true }).trim(),
  body('socialLinks').optional({ nullable: true }).trim(),
  body('coverImage').optional({ nullable: true }).trim(),
  body('coverPosition').optional().isInt(),
  body('profileColor').optional({ nullable: true }).trim(),
  body('isActive').optional().isBoolean().withMessage('isActive must be a boolean'),
  body('canPublish').optional().isBoolean().withMessage('canPublish must be a boolean')
];

const validatePasswordUpdate = [
  body('currentPassword').isLength({ min: 1 }).withMessage('Current password is required'),
  body('newPassword').isLength({ min: 6 }).withMessage('New password must be at least 6 characters')
];

// Validation error handler
const handleValidationErrors = (req, res, next) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({
      error: 'Validation Error',
      details: errors.array().map(err => ({
        field: err.path,
        message: err.msg,
        value: err.value
      }))
    });
  }
  next();
};

// PUBLIC: Get user profile by username (no auth required)
// IMPORTANT: Must be defined BEFORE /:id to avoid route conflict
router.get('/profile/:username', async (req, res) => {
  try {
    const username = req.params.username;
    const user = await prisma.user.findUnique({
      where: { username },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        username: true,
        avatar: true,
        bio: true,
        profileUrl: true,
        socialLinks: true,
        coverImage: true,
        coverPosition: true,
        profileColor: true,
        role: true,
        isVerified: true,
        createdAt: true,
        _count: { select: { news: true, posts: true } }
      }
    });
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    res.json({ success: true, data: user });
  } catch (error) {
    console.error('Error fetching public profile:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Protected routes
router.get('/', 
  authenticateToken, 
  requireEditor, 
  userController.getAllUsers
);

router.get('/stats', 
  authenticateToken, 
  requireEditor, 
  userController.getUserStats
);

router.get('/:id', 
  authenticateToken, 
  userController.getUserById
);

router.post('/', 
  authenticateToken, 
  requireAdmin, 
  validateUser, 
  handleValidationErrors,
  userController.createUser
);

router.put('/:id', 
  authenticateToken, 
  validateUser, 
  handleValidationErrors,
  userController.updateUser
);

router.delete('/:id', 
  authenticateToken, 
  requireAdmin, 
  userController.deleteUser
);

router.patch('/:id/password', 
  authenticateToken, 
  validatePasswordUpdate, 
  handleValidationErrors,
  userController.updatePassword
);

module.exports = router;
