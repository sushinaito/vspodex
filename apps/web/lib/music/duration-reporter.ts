'use client';

import { recordPerformanceDurationAction as persistDuration } from '@/lib/actions/music-server';
import { createDurationReporter } from './duration-reporting';

const reporter = createDurationReporter(persistDuration);

// ViewerProvider calls these from its existing auth/profile lifecycle, never
// from a cached profile. No new endpoint, fetch, effect timer or server render.
export const setDurationReportingIdentity = reporter.setIdentity;
export const confirmDurationReportingIdentity = reporter.confirmIdentity;

/** Local observation facade; all shared writes still authorize on the server. */
export const recordPerformanceDurationAction = reporter.report;
