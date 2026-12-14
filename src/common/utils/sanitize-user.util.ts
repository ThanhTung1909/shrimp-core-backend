export type SensitiveUserField =
  | 'passwordHash'
  | 'fcmToken'
  | 'tokenVersion'
  | 'isLocked'
  | 'mustChangePassword';

export type SanitizedUser<T> = Omit<T, SensitiveUserField>;

export function sanitizeUser<T extends object>(user: T): SanitizedUser<T>;
export function sanitizeUser<T extends object>(
  user: T | null | undefined,
): SanitizedUser<T> | undefined;
export function sanitizeUser<T extends object>(
  user: T | null | undefined,
): SanitizedUser<T> | undefined {
  if (!user || typeof user !== 'object') {
    return undefined;
  }

  const {
    passwordHash: _passwordHash,
    fcmToken: _fcmToken,
    tokenVersion: _tokenVersion,
    isLocked: _isLocked,
    mustChangePassword: _mustChangePassword,
    ...safeUser
  } = user as T & Partial<Record<SensitiveUserField, unknown>>;

  return safeUser as SanitizedUser<T>;
}

export type AdminSanitizedUser<T> = SanitizedUser<T> & { isLocked?: boolean };

export function sanitizeUserForAdmin<T extends object & { isLocked?: boolean }>(
  user: T,
): AdminSanitizedUser<T>;
export function sanitizeUserForAdmin<T extends object & { isLocked?: boolean }>(
  user: T | null | undefined,
): AdminSanitizedUser<T> | undefined;
export function sanitizeUserForAdmin<T extends object & { isLocked?: boolean }>(
  user: T | null | undefined,
): AdminSanitizedUser<T> | undefined {
  if (!user || typeof user !== 'object') {
    return undefined;
  }

  return {
    ...sanitizeUser(user),
    isLocked: Boolean(user.isLocked),
  };
}
