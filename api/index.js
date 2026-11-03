let app = null;
let initError = null;

try {
  let mod;
  try {
    mod = require('../dist/index');
  } catch (_e) {
    mod = require('../src/index');
  }
  app = mod.default || mod.app || mod;
} catch (err) {
  console.error('[Vercel Serverless] Failed to load application:', err);
  initError = {
    message: err && err.message ? err.message : String(err),
    name: err && err.name ? err.name : 'Error',
    stack: err && err.stack ? err.stack : null,
  };
}

function handler(req, res) {
  if (initError) {
    res.setHeader('Content-Type', 'application/json');
    res.statusCode = 500;
    return res.end(
      JSON.stringify(
        {
          success: false,
          error: 'Backend Initialization Error on Vercel Serverless',
          details: initError,
        },
        null,
        2
      )
    );
  }

  return app(req, res);
}

module.exports = handler;
module.exports.default = handler;
