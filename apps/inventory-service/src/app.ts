import 'reflect-metadata';
import { Module, type DynamicModule } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { BatchService } from './application/batch.service.js';
import { CatalogService } from './application/catalog.service.js';
import { LocationService } from './application/location.service.js';
import { OAuthService } from './application/oauth.service.js';
import { PostingService } from './application/posting.service.js';
import { QueryService } from './application/query.service.js';
import { SerialService } from './application/serial.service.js';
import { ReservationService } from './application/reservation.service.js';
import { ReversalService } from './application/reversal.service.js';
import { StockService } from './application/stock.service.js';
import { StocktakeService } from './application/stocktake.service.js';
import { WarehouseAccessService } from './application/warehouse-access.service.js';
import { WarehouseService } from './application/warehouse.service.js';
import { WebhookService } from './application/webhook.service.js';
import type { AppConfig } from './config.js';
import { createDatabase, type Db } from './db/database.js';
import { AuthGuard } from './infrastructure/auth/auth.guard.js';
import { PrincipalService } from './infrastructure/auth/principal.service.js';
import { TokenService } from './infrastructure/auth/token.service.js';
import { bodyErrorHandler, ErrorFilter } from './infrastructure/http/error.filter.js';
import { requestContext } from './infrastructure/http/request-context.js';
import { MutationService } from './infrastructure/idempotency/mutation.service.js';
import { createLogger, type Logger } from './infrastructure/logger.js';
import { RateLimiter } from './infrastructure/rate-limit/rate-limiter.js';
import { BatchesController } from './modules/batches.controller.js';
import { ItemsController, UnitsController } from './modules/catalog.controller.js';
import { DocumentsController } from './modules/documents.controller.js';
import { HealthController } from './modules/health.controller.js';
import { OAuthController } from './modules/oauth.controller.js';
import { OpenApiController } from './modules/openapi.controller.js';
import { ReservationsController } from './modules/reservations.controller.js';
import { SerialsController } from './modules/serials.controller.js';
import { StockController } from './modules/stock.controller.js';
import { StocktakesController } from './modules/stocktakes.controller.js';
import { WarehousesController } from './modules/warehouses.controller.js';
import { WebhooksController } from './modules/webhooks.controller.js';
import { FaultInjector } from './shared/faults.js';
import { CONFIG, DB, LOGGER } from './shared/tokens.js';

export interface AppDeps {
  config: AppConfig;
  db: Db;
  logger: Logger;
  faults: FaultInjector;
}

@Module({})
export class AppModule {
  static forRoot(deps: AppDeps): DynamicModule {
    return {
      module: AppModule,
      controllers: [
        HealthController,
        OpenApiController,
        OAuthController,
        WarehousesController,
        UnitsController,
        ItemsController,
        StockController,
        DocumentsController,
        BatchesController,
        SerialsController,
        ReservationsController,
        StocktakesController,
        WebhooksController,
      ],
      providers: [
        { provide: CONFIG, useValue: deps.config },
        { provide: DB, useValue: deps.db },
        { provide: LOGGER, useValue: deps.logger },
        { provide: FaultInjector, useValue: deps.faults },
        TokenService,
        PrincipalService,
        MutationService,
        WarehouseAccessService,
        WarehouseService,
        LocationService,
        CatalogService,
        PostingService,
        StockService,
        ReversalService,
        QueryService,
        BatchService,
        SerialService,
        ReservationService,
        StocktakeService,
        WebhookService,
        OAuthService,
        RateLimiter,
        { provide: APP_GUARD, useClass: AuthGuard },
      ],
    };
  }
}

export interface CreatedApp extends AppDeps {
  app: NestExpressApplication;
  close(): Promise<void>;
}

export async function createApp(config: AppConfig, overrides: Partial<Omit<AppDeps, 'config'>> = {}): Promise<CreatedApp> {
  const logger = overrides.logger ?? createLogger(config.LOG_LEVEL);
  const db = overrides.db ?? createDatabase(config.DATABASE_URL, config.DB_POOL_MAX, (err) => logger.warn({ err }, 'postgres idle client error'));
  const faults = overrides.faults ?? new FaultInjector();
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot({ config, db, logger, faults }), {
    bodyParser: false,
    logger: ['error', 'warn'],
  });
  app.set('trust proxy', config.TRUST_PROXY);
  app.disable('x-powered-by');
  app.use(requestContext(logger));
  app.useBodyParser('json', { limit: '1mb' });
  app.useBodyParser('urlencoded', { extended: false, limit: '16kb' });
  app.use(bodyErrorHandler(logger));
  app.useGlobalFilters(new ErrorFilter(logger));
  return {
    app,
    config,
    db,
    logger,
    faults,
    async close() {
      await app.close();
      if (!overrides.db) await db.destroy();
    },
  };
}
