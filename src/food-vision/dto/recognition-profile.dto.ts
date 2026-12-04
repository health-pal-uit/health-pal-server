import { ApiProperty } from '@nestjs/swagger';
import { IsIn } from 'class-validator';

export const recognitionProfiles = ['main10', 'main15-preview'] as const;
export type RecognitionProfile = (typeof recognitionProfiles)[number];

export class RecognitionProfileDto {
  @ApiProperty({ enum: [...recognitionProfiles] })
  @IsIn(recognitionProfiles)
  release_profile!: RecognitionProfile;
}
