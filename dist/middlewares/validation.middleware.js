"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.validateRequest = validateRequest;
const zod_1 = require("zod");
function validateRequest(schemas) {
    return async (req, res, next) => {
        try {
            if (schemas.body) {
                req.body = await schemas.body.parseAsync(req.body);
            }
            if (schemas.query) {
                req.query = (await schemas.query.parseAsync(req.query));
            }
            if (schemas.params) {
                req.params = (await schemas.params.parseAsync(req.params));
            }
            next();
        }
        catch (error) {
            if (error instanceof zod_1.ZodError) {
                const issues = error.issues.map((i) => ({
                    field: i.path.join('.'),
                    message: i.message,
                }));
                res.status(400).json({
                    success: false,
                    error: {
                        message: issues[0]?.message || 'Validation failed',
                        details: issues,
                    },
                });
                return;
            }
            next(error);
        }
    };
}
