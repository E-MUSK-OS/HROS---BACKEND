let app = null;

module.exports = (req, res) => {
  if (!app) {
    process.env.VERCEL = '1';
    try {
      const mod = require('../dist/index');
      app = mod.default || mod.app || mod;
    } catch (err) {
      console.error('[Vercel Serverless Error]', err);
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      return res.end(
        JSON.stringify(
          {
            status: 500,
            error: 'Backend Initialization Error',
            message: err && err.message ? err.message : String(err),
          },
          null,
          2
        )
      );
    }
  }

  return app(req, res);
};
