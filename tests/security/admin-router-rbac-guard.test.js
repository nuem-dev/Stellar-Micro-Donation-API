'use strict';

/**
 * Router-level RBAC guard on the /admin tree (#1124).
 */

const fs = require('fs');
const path = require('path');

describe('Issue #1124 – Admin routes require RBAC guard by construction', () => {
  const routesBootstrapPath = path.join(__dirname, '../../src/bootstrap/routes.js');
  const adminDir = path.join(__dirname, '../../src/routes/admin');

  it('routes bootstrap applies requireApiKey + requireAdmin to /admin before ADMIN_ROUTES loop', () => {
    const src = fs.readFileSync(routesBootstrapPath, 'utf8');
    const guardIdx = src.indexOf("app.use('/admin', requireApiKey, rbac.requireAdmin())");
    const loopIdx = src.indexOf('for (const [path, router] of ADMIN_ROUTES)');
    expect(guardIdx).toBeGreaterThan(-1);
    expect(loopIdx).toBeGreaterThan(-1);
    expect(guardIdx).toBeLessThan(loopIdx);
  });

  it('every admin sub-router file uses checkPermission(PERMISSIONS.ADMIN_ALL) or requireAdmin', () => {
    const files = fs.readdirSync(adminDir).filter(f => f.endsWith('.js'));
    const unprotected = [];

    for (const file of files) {
      const content = fs.readFileSync(path.join(adminDir, file), 'utf8');
      const hasGuard =
        content.includes('checkPermission') ||
        content.includes('requireAdmin') ||
        content.includes('PERMISSIONS.ADMIN');
      if (!hasGuard) unprotected.push(file);
    }

    expect(unprotected).toEqual([]);
  });
});
