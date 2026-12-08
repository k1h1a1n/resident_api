import { HttpException, HttpStatus } from '@nestjs/common';

/** Error with the JSON shape the app expects: { statusCode, message, code? }. */
export class AppError extends HttpException {
  constructor(status: HttpStatus | number, message: string, code?: string) {
    super({ statusCode: status, message, code }, status);
  }
}

export const badRequest = (message: string, code?: string) => new AppError(HttpStatus.BAD_REQUEST, message, code);
export const unauthorized = (message = 'Please log in again.') => new AppError(HttpStatus.UNAUTHORIZED, message);
export const forbidden = (message = 'You do not have permission to do this', code?: string) =>
  new AppError(HttpStatus.FORBIDDEN, message, code);
export const notFound = (what: string) => new AppError(HttpStatus.NOT_FOUND, `${what} not found`);
export const conflict = (message: string, code?: string) => new AppError(HttpStatus.CONFLICT, message, code);
export const tooMany = (message: string) => new AppError(HttpStatus.TOO_MANY_REQUESTS, message);
