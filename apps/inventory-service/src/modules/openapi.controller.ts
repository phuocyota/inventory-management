import { Controller, Get } from '@nestjs/common';
import { Public } from '../infrastructure/auth/decorators.js';
import { buildOpenApi } from '../openapi.js';

@Controller('v1')
export class OpenApiController {
  private doc: Record<string, unknown> | null = null;

  @Public()
  @Get('openapi.json')
  get() {
    this.doc ??= buildOpenApi();
    return this.doc;
  }
}
