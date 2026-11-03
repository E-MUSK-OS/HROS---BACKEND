"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.errorHandler = errorHandler;
const config_1 = require("../config");
function errorHandler(err, req, res, next) {
    // Gracefully handle Prisma unique constraint violations (P2002)
    if (err.code === 'P2002') {
        const target = err.meta?.target;
        const targetStr = Array.isArray(target) ? target.join(', ') : String(target || '');
        if (targetStr.toLowerCase().includes('email')) {
            res.status(400).json({
                success: false,
                error: { message: 'An account with this email address already exists. Only one account can be created per email address.' },
            });
            return;
        }
        res.status(400).json({
            success: false,
            error: { message: `A record with this ${targetStr || 'identifier'} already exists.` },
        });
        return;
    }
    const statusCode = err.statusCode || (res.statusCode !== 200 ? res.statusCode : 500);
    const message = err.message || 'Internal Server Error';
    console.error(`[API Error] ${req.method} ${req.originalUrl}:`, err);
    res.status(statusCode).json({
        success: false,
        error: {
            message: config_1.config.env === 'production' && statusCode === 500
                ? 'An unexpected internal server error occurred.'
                : message,
            ...(config_1.config.env !== 'production' && { stack: err.stack }),
        },
    });
}
