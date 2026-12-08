import { ApprovalDecision } from '@rm/shared/domain';
import { IsEnum, IsIn, IsOptional, IsString, IsUUID, Length, Matches, MaxLength } from 'class-validator';
import { VisitorPurpose } from '../../generated/prisma/client';

export class CreateVisitorDto {
  @IsString() @Length(1, 80) name!: string;
  @IsOptional() @IsString() @MaxLength(20) phone?: string;
  /** URL from the upload service (photos are uploaded first). */
  @IsOptional() @IsString() @MaxLength(500) photoUrl?: string;
  @IsEnum(VisitorPurpose) purpose!: VisitorPurpose;
  @IsOptional() @IsString() @MaxLength(60) company?: string;
  @IsOptional() @IsString() @MaxLength(20) vehicleNumber?: string;
  @IsUUID() flatId!: string;
}

export class DecisionDto {
  @IsEnum(ApprovalDecision) decision!: ApprovalDecision;
}

export class VisitorQueryDto {
  @IsOptional() @IsEnum(VisitorPurpose) purpose?: VisitorPurpose;
  @IsOptional() @IsIn(['true', 'false']) today?: string;
  @IsOptional() @IsUUID() flatId?: string;
}

export class CreatePreApprovalDto {
  @IsString() @Length(2, 80) guestName!: string;
  @IsOptional() @IsString() @MaxLength(20) guestPhone?: string;
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'validOn must be YYYY-MM-DD' }) validOn!: string;
}

export class VerifyCodeDto {
  @IsString() @Length(4, 12) code!: string;
}

export class DailyHelpMoveDto {
  @IsIn(['in', 'out']) direction!: 'in' | 'out';
}
