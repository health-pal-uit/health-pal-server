import { AdminSupabaseGuard } from './admin-supabase.guard';
import { RoleLevel } from 'src/auth/enums/role-level.enum';

describe('AdminSupabaseGuard', () => {
  it('should be defined', () => {
    expect(new AdminSupabaseGuard()).toBeDefined();
  });

  it('requires the admin role and verified second-factor assurance', () => {
    const guard = new AdminSupabaseGuard();
    expect(() =>
      guard.handleRequest(null, { roleLevel: RoleLevel.ADMIN, aal: 'aal1' }, null),
    ).toThrow('Admin authenticator verification required');
    expect(() =>
      guard.handleRequest(null, { roleLevel: RoleLevel.USER, aal: 'aal2' }, null),
    ).toThrow('Admin access required');
    const verified = { roleLevel: RoleLevel.ADMIN, aal: 'aal2' };
    expect(guard.handleRequest(null, verified, null)).toBe(verified);
  });
});
