import { Type } from 'class-transformer';
import { IsObject, IsUUID, Matches, ValidateIf, ValidateNested } from 'class-validator';
import { LoginDto } from './login.dto';

class AuthenticatorCodeDto {
  @IsUUID()
  factorId: string;

  @Matches(/^\d{6}$/)
  value: string;
}

export class AdminLoginDto extends LoginDto {
  @ValidateIf((_, value) => value !== undefined)
  @IsObject()
  @ValidateNested()
  @Type(() => AuthenticatorCodeDto)
  code?: AuthenticatorCodeDto;
}
