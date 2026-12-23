import { ReportWaitService } from './report-wait.service';
import { PaidGrowthService } from './paid-growth.service';
import {
  Body,
  Query,
  Header,
  Controller,
  Get,
  Headers,
  Post,
} from '@nestjs/common';
import type { CreativeAnalysisQuery } from '@shared/creative-analysis.interface';
import { RoasReportService } from './roas-report.service';
@Controller('api/growth-decision/roas-report')
export class RoasReportController {
  constructor(
    private readonly waits: ReportWaitService,
    private readonly service: RoasReportService,
    private readonly bi: PaidGrowthService,
  ) {}
  @Get('desk')
  @Header('Cache-Control', 'private, no-store')
  desk(@Query('date') date: string) {
    return this.service.desk(date);
  }
  @Get('channels') channels() {
    return this.bi.buyerChannelOptions();
  }
  @Post() query(
    @Body() q: CreativeAnalysisQuery,
    @Headers('x-report-wait') ticket?: string,
    @Headers('x-report-reconnect') reconnect?: string,
  ) {
    return this.waits.read(
      ticket,
      'roas',
      q,
      (progress) => this.service.query(q, progress),
      reconnect === '1',
    );
  }
}
