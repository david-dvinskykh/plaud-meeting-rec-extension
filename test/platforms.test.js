import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectPlatform, defaultTitle, meetingCode } from '../extension/lib/platforms.js';

test('detects meeting platforms', () => {
  assert.equal(detectPlatform('https://meet.google.com/abc-defg-hij').id, 'google-meet');
  assert.equal(detectPlatform('https://us02web.zoom.us/wc/123456789/join').id, 'zoom');
  assert.equal(detectPlatform('https://app.zoom.us/wc/123/start').id, 'zoom');
  assert.equal(detectPlatform('https://teams.microsoft.com/v2/').id, 'teams');
  assert.equal(detectPlatform('https://teams.live.com/meet/123').id, 'teams');
  assert.equal(detectPlatform('https://acme.webex.com/meet/someone').id, 'webex');
  assert.equal(detectPlatform('https://meet.jit.si/MyRoom').id, 'jitsi');
});

test('ignores non-meeting pages', () => {
  assert.equal(detectPlatform('https://meet.google.com/'), null);
  assert.equal(detectPlatform('https://zoom.us/pricing'), null);
  assert.equal(detectPlatform('http://meet.google.com/abc-defg-hij'), null);
  assert.equal(detectPlatform('https://example.com/'), null);
  assert.equal(detectPlatform('not a url'), null);
  assert.equal(detectPlatform('https://evilzoom.us/wc/1'), null);
});

test('builds readable default titles', () => {
  const d = new Date(2026, 11, 11, 9, 5);
  assert.equal(defaultTitle('Google Meet', d, 'Meet - abc-defg-hij'), 'Google Meet: abc-defg-hij 2026-12-11 09:05');
  assert.equal(defaultTitle('Zoom', d, 'Zoom'), 'Zoom 2026-12-11 09:05');
  assert.equal(defaultTitle('', d, ''), 'Meeting 2026-12-11 09:05');
});

test('meetingCode extracts Meet room codes and Zoom meeting numbers', () => {
  assert.equal(meetingCode('https://meet.google.com/abc-defg-hij?authuser=0'), 'abc-defg-hij');
  assert.equal(meetingCode('https://meet.google.com/landing'), '');
  assert.equal(meetingCode('https://us02web.zoom.us/wc/123456789/join'), '123456789');
  assert.equal(meetingCode('https://zoom.us/j/98765432101'), '98765432101');
  assert.equal(meetingCode('not a url'), '');
});

test('defaultTitle uses the room code when the tab title is generic', () => {
  const d = new Date(2026, 11, 11, 15, 21);
  assert.equal(defaultTitle('Google Meet', d, 'Meet', 'https://meet.google.com/abc-defg-hij'),
    'Google Meet: abc-defg-hij 2026-12-11 15:21');
  assert.equal(defaultTitle('Google Meet', d, 'Weekly sync - Google Meet', 'https://meet.google.com/abc-defg-hij'),
    'Google Meet: Weekly sync 2026-12-11 15:21');
});
