import { Module } from '@nestjs/common';
import { PlanModule } from '@teachhub/modules/subscription';
import { SessionChangesService } from './application/session-changes.service.js';
import { ScheduleController } from './http/schedule.controller.js';
import { ScheduleRulesModule } from './schedule-rules.module.js';

@Module({
  imports: [ScheduleRulesModule, PlanModule],
  controllers: [ScheduleController],
  providers: [SessionChangesService],
})
export class ScheduleModule {}
