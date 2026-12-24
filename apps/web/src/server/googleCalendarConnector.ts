import { googleCalendar as calendar } from '../builtinOAuthSpecs.js';
import type { ConnectorAccessLevel } from '../model.js';
import { googleAction, googleLogin, googleLogout, googleStatus, GoogleError, pageSize, pathId, requiredText, type GoogleDeps } from './googleConnector.js';

export const getGoogleCalendarStatus = googleStatus.bind(null, calendar);
export const loginGoogleCalendarConnector = googleLogin.bind(null, calendar);
export const logoutGoogleCalendarConnector = googleLogout.bind(null, calendar);

function eventTime(value: unknown) {
  if (typeof value === 'string') return /^\d{4}-\d{2}-\d{2}$/.test(value) ? { date: value } : { dateTime: requiredText(value) };
  if (!value || typeof value !== 'object') throw new GoogleError(400, '请提供活动的开始和结束时间。');
  if ('date' in value) return { date: requiredText(value.date) };
  if (!('dateTime' in value)) throw new GoogleError(400, '请提供有效的活动时间。');
  return { dateTime: requiredText(value.dateTime), ...('timeZone' in value && { timeZone: requiredText(value.timeZone) }) };
}

export function invokeGoogleCalendarAction(action: string, params: Record<string, unknown> = {},
  accessLevel: ConnectorAccessLevel = 'readonly', deps: GoogleDeps = {}) {
  return googleAction(calendar, action === 'create_event', accessLevel, deps, async json => {
    if (action === 'list_calendars') return json('/users/me/calendarList');
    const path = `/calendars/${pathId(params.calendarId ?? 'primary')}/events`;
    switch (action) {
      case 'list_events': {
        const query = new URLSearchParams({ maxResults: pageSize(params.maxResults), singleEvents: 'true', orderBy: 'startTime' });
        for (const key of ['timeMin', 'timeMax', 'q']) if (params[key] !== undefined) query.set(key, requiredText(params[key]));
        return json(`${path}?${query}`);
      }
      case 'get_event': return json(`${path}/${pathId(params.eventId)}`);
      case 'create_event': return json(path, {
        summary: requiredText(params.summary), start: eventTime(params.start), end: eventTime(params.end),
        ...(typeof params.description === 'string' && { description: params.description }),
        ...(typeof params.location === 'string' && { location: params.location }),
      });
      default: throw new GoogleError(400, '不支持的 Google Calendar 操作。');
    }
  });
}
