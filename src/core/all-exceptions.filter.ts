import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import type { Response } from 'express';

interface ErrorBody {
  statusCode: number;
  message: string;
  code?: string;
}

/** One error format for every failure; internals never leak to clients. */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Errors');

  catch(exception: unknown, host: ArgumentsHost): void {
    if (host.getType() !== 'http') return;
    const res = host.switchToHttp().getResponse<Response>();
    const body = this.toBody(exception);
    if (body.statusCode >= 500) this.logger.error(exception instanceof Error ? exception.stack : String(exception));
    res.status(body.statusCode).json(body);
  }

  private toBody(exception: unknown): ErrorBody {
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const response = exception.getResponse();
      if (typeof response === 'string') return { statusCode: status, message: response };
      const r = response as { message?: string | string[]; code?: string };
      const message = Array.isArray(r.message) ? r.message[0] : r.message;
      return { statusCode: status, message: message ?? exception.message, code: r.code };
    }
    // Prisma known request errors (unique violations, missing records) carry a P-code.
    const code = (exception as { code?: unknown })?.code;
    if (typeof code === 'string' && /^P\d{4}$/.test(code)) {
      if (code === 'P2002') return { statusCode: HttpStatus.CONFLICT, message: 'That already exists', code };
      if (code === 'P2025') return { statusCode: HttpStatus.NOT_FOUND, message: 'Not found', code };
      if (code === 'P2003') return { statusCode: HttpStatus.BAD_REQUEST, message: 'Invalid reference', code };
    }
    return { statusCode: HttpStatus.INTERNAL_SERVER_ERROR, message: 'Something went wrong. Please try again.' };
  }
}
