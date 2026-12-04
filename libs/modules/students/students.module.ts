import { Module } from '@nestjs/common';
import { PlanModule } from '@teachhub/modules/subscription';
import { BillingModule } from '@teachhub/modules/billing';
import { StudentsService } from './application/students.service.js';
import { StudentsController } from './http/students.controller.js';

@Module({
  imports: [PlanModule, BillingModule],
  controllers: [StudentsController],
  providers: [StudentsService],
  exports: [StudentsService],
})
export class StudentsModule {}
