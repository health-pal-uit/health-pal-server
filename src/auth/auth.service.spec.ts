import { Test, TestingModule } from '@nestjs/testing';
import { AuthService } from './auth.service';
import { SUPABASE_ADMIN } from 'src/supabase/supabase-admin.provider';
import { UsersService } from 'src/users/users.service';

describe('AuthService', () => {
  let service: AuthService;
  const signOut = jest.fn();

  beforeEach(async () => {
    signOut.mockReset().mockResolvedValue({ error: null });
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: SUPABASE_ADMIN, useValue: { auth: { admin: { signOut } } } },
        { provide: UsersService, useValue: {} },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('signs out only the admin session associated with the request token', async () => {
    await expect(service.logOutAdmin('test-admin-session')).resolves.toMatchObject({
      message: 'Logged out successfully',
    });
    expect(signOut).toHaveBeenCalledWith('test-admin-session', 'local');
  });

  it('does not report sign-out success if the auth provider fails', async () => {
    signOut.mockResolvedValueOnce({ error: new Error('fixture failure') });
    await expect(service.logOutAdmin('test-admin-session')).rejects.toThrow(
      'Could not end the admin session',
    );
  });
});
