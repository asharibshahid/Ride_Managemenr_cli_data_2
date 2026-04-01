const dotenv = require('dotenv');
dotenv.config({ override: true });

function _maskPrefix(s) {
    return s ? String(s).slice(0, 8) : null;
}

/**
 * ensure() - validates/normalizes environment for scripts
 * - Throws if OPENAI_API_KEY missing
 * - Sets OSRM_BASE default if missing
 * - Emits a one-line debug when DEBUG or DEBUG_ENV is truthy
 */
function ensure() {
    const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
    if (!OPENAI_API_KEY) {
        throw new Error('Missing OPENAI_API_KEY in .env');
    }

    if (!process.env.OSRM_BASE) {
        process.env.OSRM_BASE = 'https://router.project-osrm.org';
    }

    if (process.env.DEBUG || process.env.DEBUG_ENV) {
        console.log(
            `[env] OPENAI_API_KEY_exists:${!!OPENAI_API_KEY} OPENAI_API_KEY_prefix:${_maskPrefix(OPENAI_API_KEY)} OSRM_BASE:${process.env.OSRM_BASE}`
        );
    }

    return {
        OPENAI_API_KEY: process.env.OPENAI_API_KEY,
        OSRM_BASE: process.env.OSRM_BASE,
        OPENAI_BASE_URL: process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
        OPENAI_MODEL: process.env.OPENAI_MODEL
    };
}

module.exports = { ensure, get: (k, d) => process.env[k] || d };