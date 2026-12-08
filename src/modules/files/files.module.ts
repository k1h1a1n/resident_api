import { Body, Controller, Get, HttpCode, Injectable, Module, Param, Post, Put, Query, Req, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsInt, IsString, Length, Matches, Max, Min } from 'class-validator';
import type { Request, Response } from 'express';
import { createHmac, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { AppConfig } from '../../config/app-config';
import { CurrentUser, Public } from '../../core/auth/auth.decorators';
import { safeEqual } from '../../core/auth/tokens';
import { badRequest, notFound, unauthorized } from '../../core/errors';
import { PrismaService } from '../../core/prisma.service';
import type { AuthUser } from '../../core/request-context';

const MAX_KB = 10 * 1024;
const URL_TTL_SEC = 10 * 60;
const ALLOWED = /^(image\/(jpeg|png|webp|gif|heic)|application\/pdf|application\/msword|application\/vnd\.openxmlformats-officedocument\.(wordprocessingml\.document|spreadsheetml\.sheet)|application\/vnd\.ms-excel)$/;
const EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/heic': 'heic',
  'application/pdf': 'pdf',
};

class SignDto {
  @IsString() @Length(1, 120) name!: string;
  @IsString() @Matches(ALLOWED, { message: 'This file type is not allowed' }) mime!: string;
  @IsInt() @Min(1) @Max(MAX_KB) sizeKb!: number;
}

export interface SignedUpload {
  method: 'PUT';
  uploadUrl: string;
  /** Path of the stored file, relative to the API origin. */
  fileUrl: string;
  headers: Record<string, string>;
}

/**
 * Local-disk storage behind signed URLs (development and small installs).
 * Swap for S3 presigned PUT/GET in production; the client flow stays the same.
 */
@Injectable()
export class FilesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
  ) {}

  async sign(user: AuthUser, dto: SignDto, origin: string): Promise<SignedUpload> {
    const key = `${randomUUID()}.${EXT[dto.mime] ?? (dto.name.split('.').pop()?.replace(/[^a-z0-9]/gi, '').slice(0, 5) || 'bin')}`;
    await this.prisma.storedFile.create({
      data: { key, societyId: user.societyId, name: dto.name, mime: dto.mime, sizeKb: dto.sizeKb, uploadedById: user.id },
    });
    const expires = Math.floor(Date.now() / 1000) + URL_TTL_SEC;
    const sig = this.signature(key, dto.mime, expires);
    return {
      method: 'PUT',
      uploadUrl: `${origin}/api/v1/uploads/${key}?expires=${expires}&sig=${sig}`,
      fileUrl: `/api/v1/files/${key}`,
      headers: { 'Content-Type': dto.mime },
    };
  }

  /** Streams the request body to disk after checking the signature, expiry and size. */
  async receive(key: string, expires: number, sig: string, req: Request): Promise<void> {
    const file = await this.prisma.storedFile.findUnique({ where: { key } });
    if (!file) throw notFound('Upload');
    if (!Number.isFinite(expires) || expires < Date.now() / 1000) throw unauthorized('Upload link expired');
    if (!safeEqual(this.signature(key, file.mime, expires), sig ?? '')) throw unauthorized('Invalid upload link');
    if (file.uploadedAt) throw badRequest('Already uploaded');
    await mkdir(this.config.uploadDir, { recursive: true });
    const path = join(this.config.uploadDir, key);
    const limit = Math.min(MAX_KB, file.sizeKb + 64) * 1024;
    await new Promise<void>((resolve, reject) => {
      let size = 0;
      const out = createWriteStream(path);
      req.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > limit) {
          req.destroy();
          out.destroy();
          reject(badRequest('File is larger than declared'));
        }
      });
      req.pipe(out);
      out.on('finish', () => resolve());
      out.on('error', reject);
      req.on('error', reject);
    }).catch(async (err) => {
      await rm(path, { force: true });
      throw err;
    });
    await this.prisma.storedFile.update({ where: { key }, data: { uploadedAt: new Date() } });
  }

  async serve(key: string, res: Response): Promise<void> {
    const file = await this.prisma.storedFile.findUnique({ where: { key } });
    if (!file?.uploadedAt) throw notFound('File');
    const path = join(this.config.uploadDir, key);
    const info = await stat(path).catch(() => null);
    if (!info) throw notFound('File');
    res.setHeader('Content-Type', file.mime);
    res.setHeader('Content-Length', String(info.size));
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(file.name)}"`);
    createReadStream(path).pipe(res);
  }

  private signature(key: string, mime: string, expires: number): string {
    return createHmac('sha256', this.config.uploadSigningSecret).update(`${key}|${mime}|${expires}`).digest('hex');
  }
}

/** Origin the client used (works for localhost, LAN IP or a public host). */
export const requestOrigin = (req: Request) => `${req.protocol}://${req.get('host')}`;

@ApiTags('files')
@Controller()
export class FilesController {
  constructor(private readonly files: FilesService) {}

  @ApiBearerAuth()
  @Post('uploads/sign')
  sign(@CurrentUser() user: AuthUser, @Body() dto: SignDto, @Req() req: Request) {
    return this.files.sign(user, dto, requestOrigin(req));
  }

  @Public()
  @Put('uploads/:key')
  @HttpCode(204)
  upload(@Param('key') key: string, @Query('expires') expires: string, @Query('sig') sig: string, @Req() req: Request) {
    return this.files.receive(key, Number(expires), sig, req);
  }

  /** Files are addressed by unguessable keys. */
  @Public()
  @Get('files/:key')
  file(@Param('key') key: string, @Res() res: Response) {
    return this.files.serve(key, res);
  }
}

@Module({ controllers: [FilesController], providers: [FilesService] })
export class FilesModule {}
