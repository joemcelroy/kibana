/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { httpServerMock } from '@kbn/core/server/mocks';
import type { AiIndexItem } from '../../common/http_api/ai_indices';
import type { AiIndexChangeEvent } from '../ai_indices/changes';
import { createSourceDreamingChangeHandler } from './change_handler';
import type { SourceDreamingScheduleService } from './schedule';

const aiIndex = (overrides: Partial<AiIndexItem> = {}): AiIndexItem => ({
  id: 'support',
  managed: false,
  dest: { type: 'index', value: 'ai-index-idx-support' },
  automations: [],
  sources: [{ type: 'esql', value: 'FROM customers' }],
  traces: [],
  date_created: '2026-11-01T00:00:00.000Z',
  date_modified: '2026-11-01T00:00:00.000Z',
  dreaming: { enabled: true, entities: { nodes: [{ type: 'customer' }] } },
  ...overrides,
});

describe('createSourceDreamingChangeHandler', () => {
  let schedule: jest.Mocked<SourceDreamingScheduleService>;
  let available: jest.Mock;
  const request = httpServerMock.createKibanaRequest();

  const event = (change: Partial<AiIndexChangeEvent>): AiIndexChangeEvent => ({
    aiIndexId: 'support',
    spaceId: 'default',
    request,
    changed: new Set(),
    ...change,
  });

  const handler = () => createSourceDreamingChangeHandler(() => schedule, available);

  beforeEach(() => {
    schedule = { reconcile: jest.fn(), remove: jest.fn() };
    available = jest.fn().mockResolvedValue(true);
  });

  it('runs when the sources, dreaming config or dest are saved, and on delete', () => {
    expect(handler()).toMatchObject({ fields: ['sources', 'dreaming', 'dest'], when: 'saved' });
  });

  it('reconciles the source workflows with the previous version of the AI index', async () => {
    const previous = aiIndex({ sources: [] });
    const current = aiIndex();

    await handler().onChange(event({ previous, current }));

    expect(schedule.reconcile).toHaveBeenCalledWith({
      aiIndex: current,
      previous,
      spaceId: 'default',
      request,
    });
  });

  it('removes the source workflows of a deleted AI index', async () => {
    const previous = aiIndex();

    await handler().onChange(event({ previous }));

    expect(schedule.remove).toHaveBeenCalledWith({ previous, spaceId: 'default', request });
    expect(schedule.reconcile).not.toHaveBeenCalled();
  });

  it('installs nothing while dreaming is unavailable, but still removes', async () => {
    available.mockResolvedValue(false);

    await handler().onChange(event({ current: aiIndex() }));
    expect(schedule.reconcile).not.toHaveBeenCalled();

    const off = aiIndex({ dreaming: { enabled: false } });
    await handler().onChange(event({ previous: aiIndex(), current: off }));
    expect(schedule.reconcile).toHaveBeenCalledWith(expect.objectContaining({ aiIndex: off }));
  });
});
