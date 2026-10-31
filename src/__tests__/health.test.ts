import request from 'supertest';
import { app } from '../index';

describe('Health & Liveness Check API', () => {
  it('GET /api/v1/health should return system status response without exposing secrets', async () => {
    const res = await request(app).get('/api/v1/health');

    // Either 200 or 503 depending on database connection
    expect([200, 503]).toContain(res.status);
    expect(res.body).toHaveProperty('status');
    expect(res.body).toHaveProperty('app', 'HROS API Service');
    expect(res.body).toHaveProperty('version');
    expect(res.body).toHaveProperty('uptime');
    expect(res.body).toHaveProperty('timestamp');
    expect(res.body).toHaveProperty('database');

    // Ensure secrets are NOT leaked in output
    const bodyStr = JSON.stringify(res.body);
    expect(bodyStr).not.toContain('password');
    expect(bodyStr).not.toContain('secret');
  });
});
