import rateLimit from 'express-rate-limit';

// Strict rate limiter for login endpoint
export const loginLimiter = rateLimit({
  windowMs: 20 * 60 * 1000, // 20 minutes
  max: 25, // 25 login attempts per IP per 20 minutes (account lockout enforces >10 wrong passwords per account)
  message: {
    success: false,
    error: { message: 'Too many login attempts from this IP. Please try again after 20 minutes.' },
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// Rate limiter for authentication attempts (password reset, registration, admin setup)
export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 20, // 20 requests per IP
  message: {
    success: false,
    error: { message: 'Too many authentication attempts. Please try again after 15 minutes.' },
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// Rate limiter for sending workspace invitations
export const invitationLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 30, // 30 invitations per hour
  message: {
    success: false,
    error: { message: 'Too many invitations sent. Please slow down.' },
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// General API rate limiter
export const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 1000,
  message: {
    success: false,
    error: { message: 'Too many requests. Please try again later.' },
  },
  standardHeaders: true,
  legacyHeaders: false,
});
