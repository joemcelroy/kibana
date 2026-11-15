/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { AiIndexChangeHandler } from '../ai_indices/changes';
import { shouldDream } from '../dreaming/schedule';
import type { SourceDreamingScheduleService } from './schedule';

export const SOURCE_DREAMING_CHANGE_HANDLER_ID = 'source_dreaming_schedule';

/**
 * Reconciles the source dreaming workflows of an AI index when its sources, dreaming config or
 * dest is saved, and removes them, with the items they wrote, when it is deleted. While dreaming
 * is unavailable, it only removes workflows.
 */
export const createSourceDreamingChangeHandler = (
  getScheduleService: () => SourceDreamingScheduleService,
  isDreamingAvailable: (spaceId: string) => Promise<boolean>
): AiIndexChangeHandler => ({
  id: SOURCE_DREAMING_CHANGE_HANDLER_ID,
  fields: ['sources', 'dreaming', 'dest'],
  when: 'saved',
  onChange: async ({ spaceId, request, previous, current }) => {
    if (!current) {
      if (previous) {
        await getScheduleService().remove({ previous, spaceId, request });
      }
      return;
    }
    if (shouldDream(current) && !(await isDreamingAvailable(spaceId))) {
      return;
    }
    await getScheduleService().reconcile({ aiIndex: current, previous, spaceId, request });
  },
});
