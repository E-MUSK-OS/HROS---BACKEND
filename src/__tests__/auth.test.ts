import { AuthService } from '../services/auth.service';

describe('AuthService & Cryptographic Verification', () => {
  it('should securely hash and verify passwords using bcrypt', async () => {
    const rawPassword = 'SuperSecurePassword123!';
    const hash = await AuthService.hashPassword(rawPassword);

    expect(hash).not.toEqual(rawPassword);
    expect(hash).toMatch(/^\$2[aby]\$\d+\$/);

    const isMatch = await AuthService.comparePassword(rawPassword, hash);
    expect(isMatch).toBe(true);

    const isWrongMatch = await AuthService.comparePassword('WrongPassword!', hash);
    expect(isWrongMatch).toBe(false);
  });

  it('should generate and verify JWT auth tokens', () => {
    const payload = {
      userId: 'test-user-123',
      email: 'admin@hros.workspace',
      role: 'ADMIN' as const,
      fullName: 'HROS Administrator',
    };

    const token = AuthService.generateToken(payload);
    expect(typeof token).toBe('string');
    expect(token.split('.').length).toBe(3);

    const verified = AuthService.verifyToken(token);
    expect(verified).not.toBeNull();
    expect(verified?.userId).toBe(payload.userId);
    expect(verified?.email).toBe(payload.email);
    expect(verified?.role).toBe('ADMIN');
  });

  it('should reject invalid or tampered JWT tokens', () => {
    const tampered = 'header.payload.invalid_signature';
    const verified = AuthService.verifyToken(tampered);
    expect(verified).toBeNull();
  });

  it('should generate cryptographically random invitation tokens and consistent SHA-256 hashes', () => {
    const token1 = AuthService.generateSecureRandomToken();
    const token2 = AuthService.generateSecureRandomToken();

    expect(token1).not.toEqual(token2);
    expect(token1.length).toBe(64); // 32 bytes in hex = 64 chars

    const hash1 = AuthService.hashToken(token1);
    const hash2 = AuthService.hashToken(token1);
    expect(hash1).toEqual(hash2);
    expect(hash1).toHaveLength(64);
  });
});
