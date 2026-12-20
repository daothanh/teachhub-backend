import { Module } from '@nestjs/common';
import { ScheduleRulesModule } from '@teachhub/modules/schedule';
import { PlanModule } from '@teachhub/modules/subscription';
import { AttendanceService } from './application/attendance.service.js';
import { AttendanceController } from './http/attendance.controller.js';

@Module({
  imports: [ScheduleRulesModule, PlanModule],
  controllers: [AttendanceController],
  providers: [AttendanceService],
})
export class AttendanceModule {}
