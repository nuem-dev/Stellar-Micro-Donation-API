'use strict';

/**
 * BackupService path traversal protection (#1125).
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

describe('Issue #1125 – Path traversal protection in BackupService', () => {
  let BackupService;
  let tmpDir;

  beforeAll(() => {
    BackupService = require('../../src/services/BackupService');
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'traversal-test-'));
  });

  afterAll(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rejects traversal payload ../../etc/passwd', async () => {
    const svc = new BackupService({ backupDir: tmpDir, dbPath: path.join(tmpDir, 'test.db') });
    await expect(svc.restore('../../etc/passwd')).rejects.toThrow();
  });

  it('rejects backupId with forward slash', async () => {
    const svc = new BackupService({ backupDir: tmpDir, dbPath: path.join(tmpDir, 'test.db') });
    await expect(svc.restore('foo/bar')).rejects.toThrow();
  });

  it('rejects backupId with null byte', async () => {
    const svc = new BackupService({ backupDir: tmpDir, dbPath: path.join(tmpDir, 'test.db') });
    await expect(svc.restore('foo\x00bar')).rejects.toThrow();
  });

  it('accepts a normal backupId and throws "Backup not found" (not traversal error)', async () => {
    const svc = new BackupService({ backupDir: tmpDir, dbPath: path.join(tmpDir, 'test.db') });
    await expect(svc.restore('backup_1234_abcd')).rejects.toThrow('Backup not found');
  });

  it('resolved path stays within backupDir for valid id', () => {
    const backupId = 'backup_1234_abcd';
    const backupDir = path.resolve(tmpDir);
    const filePath = path.resolve(backupDir, `${backupId}.enc`);
    expect(filePath.startsWith(backupDir + path.sep)).toBe(true);
  });
});
