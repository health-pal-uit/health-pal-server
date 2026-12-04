import { ConfigService } from '@nestjs/config';
import { createClient } from '@supabase/supabase-js';
import { UsersService } from 'src/users/users.service';
import { AdminAuthService } from './admin-auth.service';

jest.mock('@supabase/supabase-js', () => ({ createClient: jest.fn() }));

describe('Admin password and authenticator sign-in', () => {
  const identity = { id: 'admin-id', email: 'admin@example.test' };
  const credentials = { email: identity.email, password: 'fixture-password' };
  const factor = {
    id: 'cfcf9ff9-9d21-4da5-a563-935d11ee2a37',
    friendly_name: 'Backup',
    factor_type: 'totp',
    status: 'verified',
  };
  const pending = { ...factor, friendly_name: 'HealthPal Admin', status: 'unverified' };
  const code = { factorId: factor.id, value: '012345' };
  const mockToken = (aal: string) =>
    `header.${Buffer.from(JSON.stringify({ aal })).toString('base64url')}.signature`;
  const password = jest.fn();
  const listFactors = jest.fn();
  const challengeAndVerify = jest.fn();
  const enroll = jest.fn();
  const unenroll = jest.fn();
  const findOneByEmail = jest.fn();
  const service = new AdminAuthService(
    new ConfigService({ SUPABASE_URL: 'http://127.0.0.1:1', SUPABASE_KEY: 'fixture-key' }),
    { findOneByEmail } as unknown as UsersService,
  );

  beforeEach(() => {
    jest.resetAllMocks();
    jest.mocked(createClient).mockReturnValue({
      auth: {
        signInWithPassword: password,
        mfa: { listFactors, challengeAndVerify, enroll, unenroll },
      },
    } as unknown as ReturnType<typeof createClient>);
    password.mockResolvedValue({
      data: { user: identity, session: { access_token: mockToken('aal1') } },
      error: null,
    });
    findOneByEmail.mockResolvedValue({ id: identity.id, role: { name: 'admin' } });
    listFactors.mockResolvedValue({ data: { totp: [factor], all: [factor] }, error: null });
    enroll.mockResolvedValue({
      data: { id: pending.id, totp: { qr_code: 'fixture-qr', secret: 'fixture-secret' } },
      error: null,
    });
    unenroll.mockResolvedValue({ error: null });
    challengeAndVerify.mockResolvedValue({
      data: { access_token: mockToken('aal2'), expires_in: 3600 },
      error: null,
    });
  });

  it('returns a challenge prompt and no access token before a code is supplied', async () => {
    expect(await service.signIn(credentials)).toEqual({
      status: 'mfa_required',
      factors: [{ id: factor.id, name: 'Backup' }],
    });
    expect(challengeAndVerify).not.toHaveBeenCalled();
    expect(createClient).toHaveBeenCalledWith(expect.any(String), expect.any(String), {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
  });

  it('returns only a verified aal2 token and its lifetime', async () => {
    expect(await service.signIn({ ...credentials, code })).toEqual({
      status: 'authenticated',
      token: mockToken('aal2'),
      expiresIn: 3600,
    });
    expect(challengeAndVerify).toHaveBeenCalledWith({ factorId: factor.id, code: '012345' });
  });

  it('denies incorrect or expired codes, unverified factors, and an unconfirmed assurance level', async () => {
    challengeAndVerify.mockResolvedValueOnce({ data: null, error: new Error('code error') });
    await expect(service.signIn({ ...credentials, code })).rejects.toThrow(
      'Invalid or expired authenticator code',
    );
    await expect(
      service.signIn({ ...credentials, code: { ...code, factorId: 'different' } }),
    ).rejects.toThrow('Choose a verified authenticator');
    challengeAndVerify.mockResolvedValueOnce({
      data: { access_token: mockToken('aal1') },
      error: null,
    });
    await expect(service.signIn({ ...credentials, code })).rejects.toThrow(
      'Invalid or expired authenticator code',
    );
  });

  it('offers first-time setup without issuing an admin session and verifies the new factor', async () => {
    listFactors.mockResolvedValue({ data: { totp: [], all: [] }, error: null });
    expect(await service.signIn(credentials)).toEqual({ status: 'setup_required' });
    expect(enroll).not.toHaveBeenCalled();
    expect(await service.signIn({ ...credentials, setup: true })).toEqual({
      status: 'setup_verification_required',
      factorId: pending.id,
      qrCode: 'fixture-qr',
      secret: 'fixture-secret',
    });
    listFactors.mockResolvedValue({ data: { totp: [], all: [pending] }, error: null });
    expect(await service.signIn({ ...credentials, code })).toMatchObject({
      status: 'authenticated',
      token: mockToken('aal2'),
    });
  });

  it('requires the existing verified factor even when setup is requested', async () => {
    listFactors.mockResolvedValue({
      data: { totp: [factor], all: [factor, { ...pending, id: 'other' }] },
      error: null,
    });
    expect(await service.signIn({ ...credentials, setup: true })).toMatchObject({
      status: 'mfa_required',
    });
    expect(enroll).not.toHaveBeenCalled();
    expect(unenroll).not.toHaveBeenCalled();
    await expect(
      service.signIn({ ...credentials, code: { ...code, factorId: 'other' } }),
    ).rejects.toThrow('Choose a verified authenticator');
  });

  it('replaces just the incomplete HealthPal factor when setup is restarted', async () => {
    listFactors.mockResolvedValue({
      data: { totp: [], all: [{ ...pending, id: 'external', friendly_name: 'Other' }, pending] },
      error: null,
    });
    expect(await service.signIn({ ...credentials, setup: true })).toMatchObject({
      status: 'setup_verification_required',
    });
    expect(unenroll).toHaveBeenCalledTimes(1);
    expect(unenroll).toHaveBeenCalledWith({ factorId: pending.id });
  });

  it('denies enrollment by non-admins', async () => {
    findOneByEmail.mockResolvedValueOnce({ id: identity.id, role: { name: 'user' } });
    await expect(service.signIn({ ...credentials, setup: true })).rejects.toThrow(
      'Admin access required',
    );
    expect(enroll).not.toHaveBeenCalled();
    expect(challengeAndVerify).not.toHaveBeenCalled();
  });
});
