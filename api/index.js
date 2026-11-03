let app = null;

module.exports = (req, res) => {
  if (!app) {
    process.env.VERCEL = '1';
    try {
      const mod = require('../dist/index');
      app = mod.default || mod.app || mod;
    } catch (err) {
      console.error('[Vercel Serverless Crash]', err);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      return res.end(
        JSON.stringify(
          {
            status: 'Vercel Lambda Initialization Caught Error',
            error: err && err.message ? err.message : String(err),
            stack: err && err.stack ? err.stack : null,
            code: err && err.code ? err.code : null,
            name: err && err.name ? err.name : 'Error',
          },
          null,
          2
        )
      );
    }
  }

  return app(req, res);
};
