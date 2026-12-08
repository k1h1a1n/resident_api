// Must be first: loads api/.env before other modules read process.env.
import './config/env-bootstrap';
import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app/app.module';
import { AppConfig } from './config/app-config';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bufferLogs: true, rawBody: true });
  app.useLogger(app.get(Logger));
  const config = app.get(AppConfig);

  app.set('trust proxy', 1);
  app.setGlobalPrefix('api/v1');
  // Files are loaded by the app from another origin (Capacitor WebView, Ionic dev server).
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  // Development accepts any origin so phones on the same Wi-Fi can call the API.
  app.enableCors({ origin: config.isProduction ? config.corsOrigins : true, exposedHeaders: ['x-request-id'] });
  app.useBodyParser('json', { limit: '1mb' });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.enableShutdownHooks();

  const document = SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle('Nestora API')
      .setDescription('Housing society management: visitors, billing, notices, polls, complaints, chat. Realtime events on Socket.IO (/socket.io, event "event").')
      .setVersion('1.0')
      .addBearerAuth()
      .build(),
  );
  SwaggerModule.setup('api/docs', app, document);

  await app.listen(config.port, '0.0.0.0');
  app.get(Logger).log(`API ready on http://localhost:${config.port}/api/v1 · docs at /api/docs`);
}

void bootstrap();
