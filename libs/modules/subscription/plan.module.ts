import { Module } from '@nestjs/common';
import { PlanService } from './application/plan.service.js';
import { ClassWritableGuard } from './http/class-writable.guard.js';
import { FeatureGuard } from './http/feature.guard.js';

/** Nguồn sự thật về gói/giới hạn, không có controller: classes, students import để kiểm hạn mức (US-0.7); module có route Pro import để dùng `@RequiresFeature`, `@RequiresWritableClass`. */
@Module({
  providers: [PlanService, FeatureGuard, ClassWritableGuard],
  exports: [PlanService, FeatureGuard, ClassWritableGuard],
})
export class PlanModule {}
