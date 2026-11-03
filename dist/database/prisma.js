"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.prisma = void 0;
exports.checkDatabaseConnection = checkDatabaseConnection;
const client_1 = require("@prisma/client");
const config_1 = require("../config");
exports.prisma = global.prisma ||
    new client_1.PrismaClient({
        log: config_1.config.env === 'development' ? ['warn', 'error'] : ['error'],
    });
if (config_1.config.env !== 'production') {
    global.prisma = exports.prisma;
}
async function checkDatabaseConnection() {
    try {
        await exports.prisma.$queryRaw `SELECT 1`;
        return { ok: true };
    }
    catch (err) {
        return { ok: false, error: err.message || 'Database connection failed' };
    }
}
