import {
  uuidSchema,
  type DeleteItemResponse,
  type ItemDetailResponse,
  type ListItemsResponse,
} from '@magpie/shared';
import { Hono, type MiddlewareHandler } from 'hono';

import type { AuthEnv } from '../auth/require-auth.js';
import type { ItemsPage } from '../db/items.js';
import { apiError, mapUnknownDataApiError } from '../errors.js';

/** The route only needs this narrow function; it never receives a service client. */
export type DeleteItem = (accessToken: string, userId: string, itemId: string) => Promise<boolean>;

export interface ItemsDeps {
  requireAuth: MiddlewareHandler<AuthEnv>;
  listItems: (accessToken: string) => Promise<ItemsPage>;
  getItemDetail: (
    accessToken: string,
    userId: string,
    itemId: string,
  ) => Promise<ItemDetailResponse | null>;
  deleteItem: DeleteItem;
}

function parseItemId(raw: string): string | null {
  const parsed = uuidSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function createItemsRoutes(deps: ItemsDeps) {
  const routes = new Hono<AuthEnv>();

  routes.use('*', deps.requireAuth);

  routes.get('/', async (c) => {
    try {
      const { items, hasMore } = await deps.listItems(c.get('accessToken'));
      const body: ListItemsResponse = { items, hasMore, nextCursor: null };
      return c.json(body);
    } catch (error) {
      const mapped = mapUnknownDataApiError(error, 'items');
      return c.json(mapped.body, mapped.status);
    }
  });

  routes.get('/:id', async (c) => {
    const itemId = parseItemId(c.req.param('id'));
    if (!itemId) return c.json(apiError('VALIDATION_FAILED', 'Invalid item ID'), 400);

    try {
      const detail = await deps.getItemDetail(c.get('accessToken'), c.get('userId'), itemId);
      if (!detail) return c.json(apiError('NOT_FOUND', 'Item not found'), 404);
      return c.json(detail);
    } catch (error) {
      const mapped = mapUnknownDataApiError(error, 'items');
      return c.json(mapped.body, mapped.status);
    }
  });

  routes.delete('/:id', async (c) => {
    const itemId = parseItemId(c.req.param('id'));
    if (!itemId) return c.json(apiError('VALIDATION_FAILED', 'Invalid item ID'), 400);

    try {
      const deleted = await deps.deleteItem(c.get('accessToken'), c.get('userId'), itemId);
      if (!deleted) return c.json(apiError('NOT_FOUND', 'Item not found'), 404);
      const body: DeleteItemResponse = { ok: true };
      return c.json(body);
    } catch (error) {
      const mapped = mapUnknownDataApiError(error, 'items');
      return c.json(mapped.body, mapped.status);
    }
  });

  return routes;
}
