// Meeting platform detection shared by the service worker, popup and tests.
// Each entry matches a web meeting client by hostname and, where the host also
// serves non-meeting pages, by path.

export const PLATFORMS = [
  {
    id: 'google-meet',
    name: 'Google Meet',
    hosts: ['meet.google.com'],
    // A live room looks like /abc-defg-hij; the landing page is not a meeting.
    path: /^\/[a-z]{3}-[a-z]{4}-[a-z]{3}(\/|$|\?)/i,
  },
  {
    id: 'zoom',
    name: 'Zoom',
    hosts: ['zoom.us', 'zoom.com'],
    hostSuffix: true,
    path: /^\/(wc|j|s)\//i,
  },
  {
    id: 'teams',
    name: 'Microsoft Teams',
    hosts: ['teams.microsoft.com', 'teams.live.com', 'teams.cloud.microsoft'],
  },
  {
    id: 'webex',
    name: 'Webex',
    hosts: ['webex.com'],
    hostSuffix: true,
  },
  {
    id: 'jitsi',
    name: 'Jitsi Meet',
    hosts: ['meet.jit.si', '8x8.vc'],
  },
  {
    id: 'whereby',
    name: 'Whereby',
    hosts: ['whereby.com'],
    hostSuffix: true,
  },
  {
    id: 'discord',
    name: 'Discord',
    hosts: ['discord.com'],
    path: /^\/channels\//i,
  },
  {
    id: 'slack',
    name: 'Slack Huddle',
    hosts: ['app.slack.com'],
  },
  {
    id: 'telegram',
    name: 'Telegram Web',
    hosts: ['web.telegram.org'],
  },
];

function hostMatches(hostname, platform) {
  const host = hostname.toLowerCase();
  return platform.hosts.some((h) =>
    host === h || (platform.hostSuffix && host.endsWith('.' + h)),
  );
}

/**
 * Returns the platform a URL belongs to, or null when it is not a known
 * meeting page. Any other tab with audio can still be recorded manually.
 */
export function detectPlatform(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  for (const platform of PLATFORMS) {
    if (!hostMatches(parsed.hostname, platform)) continue;
    if (platform.path && !platform.path.test(parsed.pathname)) continue;
    return { id: platform.id, name: platform.name };
  }
  return null;
}

/** Builds a default recording title such as "Google Meet 2026-12-11 14:05". */
export function defaultTitle(platformName, date = new Date(), tabTitle = '', url = '') {
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const cleaned = (tabTitle || '')
    .replace(/\s*[-|–]\s*(Google Meet|Zoom|Microsoft Teams|Webex|Jitsi Meet)\s*$/i, '')
    .replace(/^Meet\s*[-–]\s*/i, '')
    .trim();
  const base = platformName || 'Meeting';
  const generic = /^(meet|google meet|zoom|zoom meeting|microsoft teams|teams|webex|jitsi meet)$/i;
  if (!cleaned || generic.test(cleaned)) {
    const code = meetingCode(url);
    return code ? `${base}: ${code} ${stamp}` : `${base} ${stamp}`;
  }
  return cleaned && cleaned.length <= 80 && cleaned.toLowerCase() !== base.toLowerCase()
    ? `${base}: ${cleaned} ${stamp}`
    : `${base} ${stamp}`;
}

/** Room code from a meeting URL, e.g. "abc-defg-hij" for Google Meet, or "" when unknown. */
export function meetingCode(url) {
  let u;
  try { u = new URL(url); } catch { return ''; }
  if (u.hostname === 'meet.google.com') {
    const m = /^\/([a-z]{3}-[a-z]{4}-[a-z]{3})/i.exec(u.pathname);
    return m ? m[1].toLowerCase() : '';
  }
  if (/(^|\.)zoom\.(us|com)$/i.test(u.hostname)) {
    const m = /\/(?:wc|j|s)\/(?:join\/)?(\d{9,12})/i.exec(u.pathname);
    return m ? m[1] : '';
  }
  return '';
}
