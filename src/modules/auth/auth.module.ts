import { Module } from '@nestjs/common';
import { AuthController, DevicesController } from './auth.controller';
import { AuthService } from './auth.service';

@Module({
  controllers: [AuthController, DevicesController],
  providers: [AuthService],
})
export class AuthModule {}
