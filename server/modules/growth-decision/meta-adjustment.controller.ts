import {
  Body,
  Controller,
  Get,
  Post,
  Param,
  Req,
  BadRequestException,
} from '@nestjs/common';
import type { Request } from 'express';
import type {
  MetaAdjustmentChange,
  MetaAdjustmentTarget,
} from '@shared/api.interface';
import { MetaAdjustmentService } from './meta-adjustment.service';

// Standalone Basic Auth protects every route; mutations additionally require same-origin JSON.
@Controller('api/growth-decision/adjustments')
export class MetaAdjustmentController {
  constructor(private readonly service: MetaAdjustmentService) {}
  @Get('authorization-status') authorizationStatus() {
    return this.service.authorizationStatus();
  }
  private write(req: Request) {
    if (
      !req.headers.origin ||
      new URL(req.headers.origin).host !== req.headers.host ||
      !req.is('application/json')
    )
      throw new BadRequestException('仅允许本站确认提交');
  }
  @Get('account-billing-probe') billingProbe() {
    return this.service.billingProbe();
  }
  @Post('account-names') accountNames(
    @Req() req: Request,
    @Body() body: { accountIds: string[] },
  ) {
    this.write(req);
    return this.service.accountNames(body.accountIds);
  }
  @Post('inspect') inspect(
    @Req() req: Request,
    @Body() body: { target: MetaAdjustmentTarget; creative?: boolean },
  ) {
    this.write(req);
    return this.service.inspect(body.target, body.creative === true);
  }
  @Post('preview') preview(
    @Req() req: Request,
    @Body() body: { changes: MetaAdjustmentChange[] },
  ) {
    this.write(req);
    return this.service.preview(body.changes);
  }
  @Post(':id/submit') submit(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body: { confirmed: boolean },
  ) {
    if (body.confirmed !== true) throw new BadRequestException('需要明确确认');
    this.write(req);
    return this.service.submit(id);
  }
  @Get() list() {
    return this.service.list();
  }
}
