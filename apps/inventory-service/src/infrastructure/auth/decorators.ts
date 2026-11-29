import { SetMetadata } from '@nestjs/common';
import type { Scope } from '@inventory-platform/contracts';

export const PUBLIC_KEY = 'inventory:public';
export const SCOPE_KEY = 'inventory:scope';

/** Endpoint không cần token (health, oauth/token, openapi). */
export const Public = () => SetMetadata(PUBLIC_KEY, true);
/** Scope bắt buộc. Endpoint không khai báo scope và không Public sẽ bị từ chối (fail closed). */
export const RequireScope = (scope: Scope) => SetMetadata(SCOPE_KEY, scope);
