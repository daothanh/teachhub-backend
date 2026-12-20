import { Module } from '@nestjs/common';
import { BillingModule } from '@teachhub/modules/billing';
import { ScheduleRulesModule } from '@teachhub/modules/schedule';
import { StudentsModule } from '@teachhub/modules/students';
import { PlanModule } from '@teachhub/modules/subscription';
import { ClassesService } from './application/classes.service.js';
import { StudentImportsService } from './application/student-imports.service.js';
import { EnrollmentsService } from './application/enrollments.service.js';
import { ClassesController } from './http/classes.controller.js';
import { EnrollmentFeesController } from './http/enrollment-fees.controller.js';

@Module({
  imports: [ScheduleRulesModule, PlanModule, StudentsModule, BillingModule],
  controllers: [ClassesController, EnrollmentFeesController],
  providers: [ClassesService, EnrollmentsService, StudentImportsService],
})
export class ClassesModule {}
