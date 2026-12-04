import { ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createClient } from '@supabase/supabase-js';
import { UsersService } from 'src/users/users.service';
import { AdminLoginDto } from './dto/admin-login.dto';

/** Read the assurance level of an access token already validated by Supabase. */
export function hasAdminAssurance(accessToken: string): boolean {
  try {
    const parts = accessToken.split('.');
    return (
      parts.length === 3 && JSON.parse(Buffer.from(parts[1], 'base64url').toString()).aal === 'aal2'
    );
  } catch {
    return false;
  }
}

@Injectable()
export class AdminAuthService {
  constructor(
    private readonly config: ConfigService,
    private readonly users: UsersService,
  ) {}

  async signIn({ email, password, code }: AdminLoginDto) {
    // The password session and any elevated session belong to this request only.
    const client = createClient(
      this.config.getOrThrow<string>('SUPABASE_URL'),
      this.config.get<string>('SUPABASE_ANON_KEY') ||
        this.config.getOrThrow<string>('SUPABASE_KEY'),
      { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } },
    );
    const { data, error } = await client.auth.signInWithPassword({ email, password });
    if (error || !data.user?.email || !data.session) {
      throw new UnauthorizedException('Invalid credentials');
    }
    const admin = await this.users.findOneByEmail(data.user.email);
    if (admin?.id !== data.user.id || admin.role?.name !== 'admin') {
      throw new ForbiddenException('Admin access required');
    }

    const { data: factors, error: factorError } = await client.auth.mfa.listFactors();
    if (factorError) throw new UnauthorizedException('Could not check authenticator setup');
    const verifiedFactors = factors?.totp ?? [];
    if (verifiedFactors.length === 0) {
      throw new ForbiddenException(
        'Set up and verify an authenticator before signing in as admin.',
      );
    }
    if (!code) {
      return {
        status: 'mfa_required' as const,
        factors: verifiedFactors.map(({ id, friendly_name }) => ({ id, name: friendly_name })),
      };
    }

    const factor = verifiedFactors.find(({ id }) => id === code.factorId);
    if (!factor) throw new UnauthorizedException('Choose a verified authenticator');
    const { data: verified, error: verifyError } = await client.auth.mfa.challengeAndVerify({
      factorId: factor.id,
      code: code.value,
    });
    if (verifyError || !verified || !hasAdminAssurance(verified.access_token)) {
      throw new UnauthorizedException('Invalid or expired authenticator code');
    }
    return {
      status: 'authenticated' as const,
      token: verified.access_token,
      expiresIn: verified.expires_in,
    };
  }
}
