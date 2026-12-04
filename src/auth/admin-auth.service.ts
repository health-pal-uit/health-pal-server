import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createClient } from '@supabase/supabase-js';
import { UsersService } from 'src/users/users.service';
import { AdminLoginDto } from './dto/admin-login.dto';

const AUTHENTICATOR_NAME = 'HealthPal Admin';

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

  async signIn({ email, password, code, setup }: AdminLoginDto) {
    if (setup && code) throw new BadRequestException('Start setup before verifying your code');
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
    if (factorError || !factors)
      throw new ServiceUnavailableException('Could not check authenticator setup');
    const { totp: verifiedFactors, all } = factors;
    const pending = all.find(
      (factor) =>
        factor.factor_type === 'totp' &&
        factor.status === 'unverified' &&
        factor.friendly_name === AUTHENTICATOR_NAME,
    );
    const hasVerifiedFactor = all.some(({ status }) => status === 'verified');
    if (!code) {
      if (verifiedFactors.length) {
        return {
          status: 'mfa_required' as const,
          factors: verifiedFactors.map(({ id, friendly_name }) => ({ id, name: friendly_name })),
        };
      }
      if (hasVerifiedFactor)
        throw new ForbiddenException(
          'Your account uses another MFA method. Contact your administrator to set up a TOTP authenticator.',
        );
      if (!setup) return { status: 'setup_required' as const };

      // Replace only this account's unfinished HealthPal setup. Verified factors are never reset here.
      if (pending) {
        const { error: removeError } = await client.auth.mfa.unenroll({ factorId: pending.id });
        if (removeError)
          throw new ServiceUnavailableException('Could not restart authenticator setup');
      }
      const { data: enrollment, error: enrollError } = await client.auth.mfa.enroll({
        factorType: 'totp',
        friendlyName: AUTHENTICATOR_NAME,
        issuer: 'HealthPal',
      });
      if (enrollError || !enrollment)
        throw new ServiceUnavailableException('Could not start authenticator setup');
      return {
        status: 'setup_verification_required' as const,
        factorId: enrollment.id,
        qrCode: enrollment.totp.qr_code,
        secret: enrollment.totp.secret,
      };
    }

    const eligibleFactors = hasVerifiedFactor ? verifiedFactors : pending ? [pending] : [];
    const factor = eligibleFactors.find(({ id }) => id === code.factorId);
    if (!factor)
      throw new UnauthorizedException('Choose a verified authenticator or restart setup');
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
