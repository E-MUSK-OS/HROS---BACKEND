import rateLimit from 'express-rate-limit';

// Rate limiter for authentication attempts (login, password reset, admin setup)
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
