import { describe, expect, it } from 'vitest';
import { sanitizeUser, sanitizeUserForAdmin } from './sanitize-user.util.js';

describe('sanitizeUser', () => {
  it('strips passwordHash, fcmToken, tokenVersion, isLocked, and mustChangePassword while preserving safe fields', () => {
    const raw = {
      userId: 'user-1',
      fullName: 'Nguyen Van A',
      phoneNumber: '0901234567',
      email: 'a@example.com',
      role: 'FARMER',
      isActive: true,
      passwordHash: '$2b$10$secret',
      fcmToken: 'fcm-token-xyz',
      tokenVersion: 5,
      isLocked: true,
      mustChangePassword: true,
    };

    const safe = sanitizeUser(raw);

    expect(safe).toEqual({
      userId: 'user-1',
      fullName: 'Nguyen Van A',
      phoneNumber: '0901234567',
      email: 'a@example.com',
      role: 'FARMER',
      isActive: true,
    });
    expect(safe).not.toHaveProperty('passwordHash');
    expect(safe).not.toHaveProperty('fcmToken');
    expect(safe).not.toHaveProperty('tokenVersion');
    expect(safe).not.toHaveProperty('isLocked');
    expect(safe).not.toHaveProperty('mustChangePassword');
  });

  it('does not mutate the original input object', () => {
    const raw = {
      userId: 'user-1',
      passwordHash: 'secret',
      fcmToken: 'fcm',
      tokenVersion: 1,
      isLocked: false,
      mustChangePassword: false,
    };

    sanitizeUser(raw);

    expect(raw.passwordHash).toBe('secret');
    expect(raw.tokenVersion).toBe(1);
  });

  it('returns undefined for null or undefined inputs', () => {
    expect(sanitizeUser(null)).toBeUndefined();
    expect(sanitizeUser(undefined)).toBeUndefined();
  });
});

describe('sanitizeUserForAdmin', () => {
  it('preserves isLocked boolean while stripping passwordHash, fcmToken, tokenVersion, and mustChangePassword', () => {
    const lockedRaw = {
      userId: 'user-1',
      fullName: 'Nguyen Van A',
      phoneNumber: '0901234567',
      email: 'a@example.com',
      role: 'FARMER',
      isActive: true,
      passwordHash: '$2b$10$secret',
      fcmToken: 'fcm-token-xyz',
      tokenVersion: 5,
      isLocked: true,
      mustChangePassword: true,
    };

    const unlockedRaw = { ...lockedRaw, isLocked: false };

    const lockedSafe = sanitizeUserForAdmin(lockedRaw);
    const unlockedSafe = sanitizeUserForAdmin(unlockedRaw);

    expect(lockedSafe).toEqual({
      userId: 'user-1',
      fullName: 'Nguyen Van A',
      phoneNumber: '0901234567',
      email: 'a@example.com',
      role: 'FARMER',
      isActive: true,
      isLocked: true,
    });
    expect(unlockedSafe.isLocked).toBe(false);
    expect(lockedSafe).not.toHaveProperty('passwordHash');
    expect(lockedSafe).not.toHaveProperty('fcmToken');
    expect(lockedSafe).not.toHaveProperty('tokenVersion');
    expect(lockedSafe).not.toHaveProperty('mustChangePassword');
  });

  it('does not mutate the original input object', () => {
    const raw = {
      userId: 'user-1',
      passwordHash: 'secret',
      fcmToken: 'fcm',
      tokenVersion: 1,
      isLocked: true,
      mustChangePassword: false,
    };

    sanitizeUserForAdmin(raw);

    expect(raw.passwordHash).toBe('secret');
    expect(raw.tokenVersion).toBe(1);
    expect(raw.isLocked).toBe(true);
  });

  it('returns undefined for null or undefined inputs', () => {
    expect(sanitizeUserForAdmin(null)).toBeUndefined();
    expect(sanitizeUserForAdmin(undefined)).toBeUndefined();
  });
});
