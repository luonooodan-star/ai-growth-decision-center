import { health, maintenance } from './workspace-health';
import { ReportWaitService } from './report-wait.service';
import { Controller, Get, Header, Headers, Post, Query } from '@nestjs/common';
import type {
  BiCampaignHistoryQuery,
  BiQuery,
} from '@shared/paid-growth.interface';
import { PaidGrowthService } from './paid-growth.service';
import { LocalDatabaseService } from '@server/database/local-database.service';
import type { MetricStandardProduct } from '@shared/metric-signals';
import type { AdjustmentQuery } from '@shared/api.interface';
import { AdAdjustmentService } from './ad-adjustment.service';

@Controller('api/growth-decision/bi')
export class PaidGrowthController {
  constructor(
    private readonly waits: ReportWaitService,
    private readonly service: PaidGrowthService,
    private readonly db: LocalDatabaseService,
    private readonly adjustment: AdAdjustmentService,
  ) {}
  @Get('health')
  @Header('Cache-Control', 'private, no-store')
  health() {
    return health();
  }
  @Post('maintenance') maintenance(@Headers('x-storage-action') mode: string) {
    return maintenance(mode);
  }
  @Get('storage-status')
  @Header('Cache-Control', 'private, no-store')
  storageStatus() {
    return {
      ...this.db.checkReportStorage(),
      doris: this.service.lastDorisRead(),
    };
  }
  @Get('standards') standards(): MetricStandardProduct[] {
    return this.db.listMetricStandards();
  }
  @Get('metric-library') metricLibrary() {
    return this.db.listMetricLibrary();
  }
  @Get('day') day(
    @Query() query: BiQuery,
    @Headers('x-report-wait') ticket?: string,
    @Headers('x-report-reconnect') reconnect?: string,
  ) {
    return this.waits.read(
      ticket,
      'day',
      query,
      (progress) => this.service.day(query, progress),
      reconnect === '1',
    );
  }
  @Get('intraday') intraday(@Query() q: BiQuery & { at: string }) {
    return { totals: this.service.intraday(q) };
  }
  @Get('campaign-history') campaignHistory(
    @Query() query: BiCampaignHistoryQuery,
    @Headers('x-report-wait') ticket?: string,
    @Headers('x-report-reconnect') reconnect?: string,
  ) {
    return this.waits.read(
      ticket,
      'campaign-history',
      query,
      () => this.service.campaignHistory(query),
      reconnect === '1',
    );
  }
  @Get('channel-spend') channelSpend(
    @Query('date') date: string,
    @Query('appId') appId: string,
    @Headers('x-report-wait') ticket?: string,
    @Query('refresh') refresh?: string,
    @Headers('x-report-reconnect') reconnect?: string,
  ) {
    return this.waits.read(
      ticket,
      'channel-spend',
      { date, appId, refresh },
      () => this.service.channelSpend(date, appId, refresh === '1'),
      reconnect === '1',
    );
  }
  @Get('adjustment-day') adjustmentDay(@Query() query: AdjustmentQuery) {
    return this.adjustment.day(query);
  }
  @Get('products') products() {
    return this.service.products();
  }
  @Get('products/options') productOptions() {
    return this.service.productOptions();
  }
  @Post('products/sync') sync() {
    return this.service.syncProducts();
  }
}
