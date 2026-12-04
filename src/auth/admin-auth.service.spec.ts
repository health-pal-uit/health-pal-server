import { ConfigService } from '@nestjs/config';
import { createClient } from '@supabase/supabase-js';
import { UsersService } from 'src/users/users.service';
import { AdminAuthService } from './admin-auth.service';

jest.mock('@supabase/supabase-js', () => ({ createClient: jest.fn() }));

describe('Admin password and authenticator sign-in', () => {
  const identity = { id: 'admin-id', email: 'admin@example.test' };
  const credentials = { email: identity.email, password: 'fixture-password' };
  const factor = { id: 'cfcf9ff9-9d21-4da5-a563-935d11ee2a37', friendly_name: 'Backup' };
  const code = { factorId: factor.id, value: '012345' };
  const mockToken = (aal: string) =>
    `header.${Buffer.from(JSON.stringify({ aal })).toString('base64url')}.signature`;
  const password = jest.fn();
  const listFactors = jest.fn();
  const challengeAndVerify = jest.fn();
  const findOneByEmail = jest.fn();
  const service = new AdminAuthService(
    new ConfigService({ SUPABASE_URL: 'http://127.0.0.1:1', SUPABASE_KEY: 'fixture-key' }),
    { findOneByEmail } as unknown as UsersService,
  );

  beforeEach(() => {
    jest.resetAllMocks();
    jest
      .mocked(createClient)
      .mockReturnValue({
        auth: { signInWithPassword: password, mfa: { listFactors, challengeAndVerify } },
      } as unknown as ReturnType<typeof createClient>);
    password.mockResolvedValue({
      data: { user: identity, session: { access_token: mockToken('aal1') } },
      error: null,
    });
    findOneByEmail.mockResolvedValue({ id: identity.id, role: { name: 'admin' } });
    listFactors.mockResolvedValue({ data: { totp: [factor] }, error: null });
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

  it('denies unenrolled admins and non-admins', async () => {
    listFactors.mockResolvedValueOnce({ data: { totp: [] }, error: null });
    await expect(service.signIn(credentials)).rejects.toThrow('Set up and verify an authenticator');
    findOneByEmail.mockResolvedValueOnce({ id: identity.id, role: { name: 'user' } });
    await expect(service.signIn(credentials)).rejects.toThrow('Admin access required');
    expect(challengeAndVerify).not.toHaveBeenCalled();
  });
});
