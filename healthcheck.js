// Docker liveness check: only inspect the supervisor heartbeat; never make network calls.
const fs = require('fs');

const file = process.env.HUYA_HEARTBEAT_FILE || '/tmp/huya-bot/heartbeat';
const configuredMaxAge = Number(process.env.HUYA_HEARTBEAT_MAX_AGE_MS);
const maxAgeMs = Number.isFinite(configuredMaxAge) ? Math.max(1000, configuredMaxAge) : 90_000;

function isHealthy({ heartbeatFile = file, maxAge = maxAgeMs, now = Date.now, stat = fs.statSync } = {}) {
    try {
        return now() - stat(heartbeatFile).mtimeMs <= maxAge;
    } catch (_) {
        return false;
    }
}

if (require.main === module && !isHealthy()) process.exitCode = 1;

module.exports = { isHealthy };
