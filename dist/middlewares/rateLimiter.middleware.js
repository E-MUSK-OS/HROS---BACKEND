"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.apiLimiter = exports.invitationLimiter = exports.authLimiter = exports.loginLimiter = void 0;
const express_rate_limit_1 = __importDefault(require("express-rate-limit"));
// Strict rate limiter for login endpoint
exports.loginLimiter = (0, express_rate_limit_1.default)({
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
exports.authLimiter = (0, express_rate_limit_1.default)({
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
exports.invitationLimiter = (0, express_rate_limit_1.default)({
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
exports.apiLimiter = (0, express_rate_limit_1.default)({
    windowMs: 15 * 60 * 1000,
    max: 1000,
    message: {
        success: false,
        error: { message: 'Too many requests. Please try again later.' },
    },
    standardHeaders: true,
    legacyHeaders: false,
});
