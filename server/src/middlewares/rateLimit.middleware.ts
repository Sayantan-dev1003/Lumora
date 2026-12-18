import rateLimit from "express-rate-limit";

// Global Rate Limiter: 100 requests per minute by default. The environment
// override exists for controlled synthetic benchmarks; cap it to avoid accidental
// unbounded limits in deployed environments.
const configuredGlobalLimit = Number.parseInt(process.env.GLOBAL_RATE_LIMIT_MAX || '100', 10);
const globalLimit = Number.isInteger(configuredGlobalLimit) && configuredGlobalLimit > 0
    ? Math.min(configuredGlobalLimit, 100000)
    : 100;

export const globalLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: globalLimit,
    message: {
        success: false,
        message: "Too many requests from this IP, please try again after 15 minutes",
    },
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res, _next, options) => {
        console.warn(`Rate limit exceeded: Global limit hit by IP ${req.ip}`);
        res.status(options.statusCode).json(options.message);
    },
});

// Auth Rate Limiter: 5 login/signup attempts per minute
export const authLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 5,
    message: {
        success: false,
        message: "Too many login attempts, please try again after 1 minute",
    },
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res, _next, options) => {
        console.warn(`Rate limit exceeded: Auth limit hit by IP ${req.ip} for route ${req.originalUrl}`);
        res.status(options.statusCode).json(options.message);
    },
});
