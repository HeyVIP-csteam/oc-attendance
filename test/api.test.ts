// Integration tests: the real Worker (Hono app, webhook, recompute, cron) against the real migrations in SQLite.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HOUR, MIN } from '../src/shared/time';
import { CHAT, fixture, Harness, lk, TEST_KEYWORDS, TEST_PARSER } from './helpers';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const D = '2026-10-15';
const D2 = '2026-10-16';

describe('end-to-end acceptance flow', () => {
  it('IN → BREAK → RESUME → OUT reaches Dashboard, Attendance and Reports with correct totals', async () => {
    const { h, e1 } = await fixture();
    await h.roster(e1, D, 'A');
    let r = await h.send({ text: 'IN', ts: lk(D, '06:58'), thread: 1001 });
    expect(r.status).toBe(200);
    expect(r.json.status).toBe('PROCESSED');
    expect(h.tg.filter((c) => c.method === 'sendMessage').at(-1)?.body.text).toMatch(/Clock In recorded · 06:58/);

    const ov1 = await h.req('GET', `/api/overview?date=${D}`);
    expect(ov1.json).toMatchObject({ expected: 1, working: 1, clockedIn: 1 });

    await h.send({ text: 'BREAK', ts: lk(D, '10:00'), thread: 1001 });
    expect((await h.req('GET', `/api/overview?date=${D}`)).json.onBreak).toBe(1);
    await h.send({ text: 'resume', ts: lk(D, '10:25'), thread: 1001 });
    await h.send({ text: 'Out', ts: lk(D, '15:04'), thread: 1001 });

    const att = await h.req('GET', `/api/attendance?from=${D}&to=${D}`);
    expect(att.json.total).toBe(1);
    expect(att.json.rows[0]).toMatchObject({ employee_code: 'E001', status: 'ON_TIME', late_min: 0, early_min: 0, break_count: 1, total_break_ms: 25 * MIN,
      shift_duration_ms: 8 * HOUR + 6 * MIN, net_worked_ms: 8 * HOUR + 6 * MIN - 25 * MIN });

    const rep = await h.req('GET', `/api/reports?from=${D}&to=${D}`);
    expect(rep.json.mode).toBe('summary');
    expect(rep.json.rows[0]).toMatchObject({ employee_code: 'E001', scheduled: 1, present: 1, absent: 0, breaks: 1, break_ms: 25 * MIN, shift_ms: 8 * HOUR + 6 * MIN });

    const detail = await h.req('GET', `/api/sessions/${e1}/${D}`);
    expect(detail.json.events.map((e: any) => e.event_type)).toEqual(['CLOCK_IN', 'BREAK_START', 'BREAK_END', 'CLOCK_OUT']);
    expect(detail.json.events[0]).toMatchObject({ raw_text: 'IN', telegram_message_ts: lk(D, '06:58'), raw_received_at: lk(D, '06:58') + 2000 });
  });
});

describe('Telegram webhook', () => {
  it('test 13: wrong secret → 401 and nothing stored', async () => {
    const { h } = await fixture();
    const r = await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1001, secret: 'wrong' });
    expect(r.status).toBe(401);
    expect(h.db.get('SELECT COUNT(*) AS n FROM telegram_messages')).toEqual({ n: 0 });
  });

  it('clean: wipes the bot (token, account, webhook, secret) but keeps attendance; a new bot can be set up', async () => {
    const { h, e1 } = await fixture();
    await h.roster(e1, D, 'A');
    expect((await h.send({ text: 'IN', ts: lk(D, '06:58'), thread: 1001 })).json.status).toBe('PROCESSED');
    const oldSecret = await h.secretFor('LKR');
    const r = await h.req('POST', '/api/bots/LKR/clean');
    expect(r.status).toBe(200);
    expect(r.json.webhookRemoved).toBe(true);
    const b = h.db.get<Record<string, unknown>>("SELECT * FROM telegram_bots WHERE currency_code = 'LKR'")!;
    expect([b.status, b.token_ciphertext, b.username, b.webhook_url, b.bot_user_id]).toEqual(['NOT_SET', null, null, null, null]);
    expect((await h.session(e1, D))!.actual_in_at).toBe(lk(D, '06:58')); // attendance kept
    expect((await h.send({ text: 'OUT', ts: lk(D, '15:00'), thread: 1001, secret: oldSecret })).status).toBe(401); // old secret is dead
    expect(h.db.get("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'BOT_CLEARED'")).toEqual({ n: 1 });
    await h.setupBot('LKR', 700000009);
    expect((await h.send({ text: 'OUT', ts: lk(D, '15:01'), thread: 1001 })).json.status).toBe('PROCESSED');
  });

  it('unknown currency path → 404; bot mid-setup (NOT_SET) with a valid secret is accepted; stopped bot → 503', async () => {
    const { h } = await fixture();
    expect((await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1001, code: 'XYZ', secret: 'x' })).status).toBe(404);
    expect((await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1001, code: 'USD' })).status).toBe(200);
    await h.req('POST', '/api/bots/LKR/stop');
    expect((await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1001 })).status).toBe(503);
  });

  it('test 10: duplicate update (Telegram retry) and the same message via a second bot create one event', async () => {
    const { h, e1 } = await fixture();
    await h.roster(e1, D, 'A');
    const first = await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1001, updateId: 5001 });
    const retry = await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1001, updateId: 5001, at: lk(D, '07:01') });
    expect(first.json.status).toBe('PROCESSED');
    expect(retry.json.status).toBe('DUPLICATE');
    await h.setupBot('MYR', 700000002);
    const other = await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1001, code: 'MYR', updateId: 9001, messageId: 5001 });
    expect(other.json.status).toMatch(/IGNORED_OTHER_BOT|DUPLICATE/);
    expect(h.db.get('SELECT COUNT(*) AS n FROM attendance_events')).toEqual({ n: 1 });
  });

  it('test 18: database write failure → 500, nothing partial; Telegram retry succeeds once', async () => {
    const { h, e1 } = await fixture();
    await h.roster(e1, D, 'A');
    h.db.failNextBatch = /INSERT INTO attendance_events/;
    const r = await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1001, updateId: 6001 });
    expect(r.status).toBe(500);
    expect(h.db.get('SELECT COUNT(*) AS n FROM telegram_messages')).toEqual({ n: 0 });
    const again = await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1001, updateId: 6001, at: lk(D, '07:02') });
    expect(again.status).toBe(200);
    expect(again.json.status).toBe('PROCESSED');
    expect(h.db.get('SELECT COUNT(*) AS n FROM attendance_events')).toEqual({ n: 1 });
    expect((await h.session(e1, D))!.actual_in_at).toBe(lk(D, '07:00'));
  });

  it('recompute failure after the event is stored is healed by the cron job', async () => {
    const { h, e1 } = await fixture();
    await h.roster(e1, D, 'A');
    h.db.failNextBatch = /INSERT INTO attendance_sessions/;
    const r = await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1001 });
    expect(r.json.status).toBe('PROCESSED');
    expect((await h.session(e1, D))?.actual_in_at ?? null).toBeNull();
    await h.cron(lk(D, '07:10'));
    expect((await h.session(e1, D))!.actual_in_at).toBe(lk(D, '07:00'));
  });

  it('test 11 / 12: wrong topic, no topic, unregistered topic and forwarded messages never create attendance', async () => {
    const { h } = await fixture();
    const general = await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: null });
    const unmapped = await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 4040 });
    const fwd = await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1001, forwarded: true });
    expect([general.json.status, unmapped.json.status, fwd.json.status]).toEqual(['REJECTED_IDENTITY', 'REJECTED_IDENTITY', 'REJECTED_IDENTITY']);
    expect(h.db.get('SELECT COUNT(*) AS n FROM attendance_events')).toEqual({ n: 0 });
    expect(h.db.rows('SELECT code FROM attendance_exceptions ORDER BY id').map((x: any) => x.code)).toEqual(['NO_TOPIC', 'WRONG_TOPIC_UNMAPPED', 'UNTRUSTED_SOURCE']);
  });

  it('messages from chats that are not allowed are ignored and not stored', async () => {
    const { h } = await fixture();
    const r = await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1001, chat: -1009999999999 });
    expect(r.json.status).toBe('IGNORED_CHAT');
    expect(h.db.get('SELECT COUNT(*) AS n FROM telegram_messages')).toEqual({ n: 0 });
  });

  it('ordinary chat in General is not stored; near-miss punches become pending review', async () => {
    const { h } = await fixture();
    expect((await h.send({ text: 'good morning', ts: lk(D, '07:00'), thread: null })).json.status).toBe('IGNORED');
    const nm = await h.send({ text: 'IN 08:30', ts: lk(D, '08:31'), thread: 1001 });
    expect(nm.json.status).toBe('PENDING_REVIEW');
    expect(h.db.get('SELECT COUNT(*) AS n FROM telegram_messages')).toEqual({ n: 1 });
    expect(h.db.get('SELECT COUNT(*) AS n FROM attendance_events')).toEqual({ n: 0 });
  });

  it('edited punch messages are recorded for review and never change the original event', async () => {
    const { h, e1 } = await fixture();
    await h.roster(e1, D, 'A');
    const orig = await h.send({ text: 'IN', ts: lk(D, '07:20'), thread: 1001 });
    await h.send({ text: 'IN 07:00', ts: lk(D, '07:20'), thread: 1001, messageId: orig.messageId, edited: { editTs: lk(D, '07:45') } });
    expect((await h.session(e1, D))!.actual_in_at).toBe(lk(D, '07:20'));
    expect(h.db.get("SELECT code FROM attendance_exceptions WHERE code = 'EDITED_MESSAGE'")).toBeTruthy();
  });

  it('inactive employees and migrated topics', async () => {
    const { h, e1 } = await fixture();
    await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1001 });
    // migrate E001 to a new topic, the old one becomes unmapped
    h.now(lk(D, '12:00'));
    await h.req('PUT', `/api/employees/${e1}`, { code: 'E001', name: 'Nimal Perera', currency: 'LKR', timezone: 'Asia/Colombo', chatId: String(CHAT), threadId: '2001' });
    expect((await h.send({ text: 'OUT', ts: lk(D, '15:00'), thread: 2001 })).json.status).toBe('PROCESSED');
    expect((await h.send({ text: 'IN', ts: lk(D2, '07:00'), thread: 1001 })).json.codes).toEqual(['WRONG_TOPIC_UNMAPPED']);
    const hist = await h.req('GET', `/api/employees/${e1}`);
    expect(hist.json.mappings).toHaveLength(2);
    h.now(lk(D2, '09:00'));
    await h.req('POST', `/api/employees/${e1}/deactivate`, { reason: 'Resigned' });
    expect((await h.send({ text: 'IN', ts: lk(D2, '10:00'), thread: 2001 })).json.codes).toEqual(['WRONG_TOPIC_UNMAPPED']);
    expect(h.db.get('SELECT COUNT(*) AS n FROM attendance_events WHERE employee_id = ?', e1)).toEqual({ n: 2 }); // history kept
  });
});

describe('shifts, roster and rotation', () => {
  it('test 5: rotating shifts — each punch attaches to the instance in force', async () => {
    const { h, e1 } = await fixture();
    await h.roster(e1, D, 'A');
    await h.roster(e1, D2, 'B');
    await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1001 });
    await h.send({ text: 'OUT', ts: lk(D, '15:00'), thread: 1001 });
    await h.send({ text: 'IN', ts: lk(D2, '15:12'), thread: 1001 });
    await h.send({ text: 'OUT', ts: lk(D2, '23:00'), thread: 1001 });
    expect((await h.session(e1, D))!.status).toBe('ON_TIME');
    const s2 = (await h.session(e1, D2))!;
    expect(s2.status).toBe('LATE');
    expect(s2.late_min).toBe(12); // full minutes from 15:00 (grace only decides it is late)
  });

  it('test 6: overnight C shift — OUT after midnight belongs to the night that started on the 15th', async () => {
    const { h, e1 } = await fixture();
    await h.roster(e1, D, 'C');
    await h.send({ text: 'IN', ts: lk(D, '22:57'), thread: 1001 });
    await h.send({ text: 'BREAK', ts: lk(D2, '02:00'), thread: 1001 });
    await h.send({ text: 'RESUME', ts: lk(D2, '02:40'), thread: 1001 });
    await h.send({ text: 'OUT', ts: lk(D2, '07:01'), thread: 1001 });
    const s = (await h.session(e1, D))!;
    expect(s).toMatchObject({ status: 'ON_TIME', total_break_ms: 40 * MIN, net_worked_ms: 8 * HOUR + 4 * MIN - 40 * MIN });
    expect(await h.session(e1, D2)).toBeUndefined();
  });

  it('test 7: a temporary roster change recomputes the past session and is audited', async () => {
    const { h, e1 } = await fixture();
    await h.roster(e1, D, 'A');
    await h.send({ text: 'IN', ts: lk(D, '09:00'), thread: 1001 });
    await h.send({ text: 'OUT', ts: lk(D, '17:00'), thread: 1001 });
    expect((await h.session(e1, D))!.status).toBe('LATE'); // the A shift is wrong for this day
    h.now(lk(D2, '09:00'));
    await h.req('POST', '/api/shifts', { code: 'D', name: 'Day Shift', start: '09:00', end: '17:00', breakMinutes: 60 });
    const dShift = h.db.get<{ id: number }>("SELECT id FROM shift_templates WHERE code = 'D'")!.id;
    const r = await h.req('PUT', '/api/roster/cell', { employeeId: e1, date: D, value: dShift, reason: 'Moved to day shift for training' });
    expect(r.status).toBe(200);
    const s = (await h.session(e1, D))!;
    expect(s.status).toBe('ON_TIME');
    expect(h.db.get("SELECT adjustment_status FROM shift_instances WHERE employee_id = ? AND shift_date = ?", e1, D)).toEqual({ adjustment_status: 'ADJUSTED' });
    expect(h.db.get("SELECT note FROM audit_logs WHERE action = 'SHIFT_INSTANCE_ADJUSTED' ORDER BY id DESC")).toEqual({ note: 'Moved to day shift for training' });
  });

  it('template edits apply to future instances only; past results keep their snapshot', async () => {
    const { h, e1 } = await fixture(lk(D, '05:00'));
    await h.roster(e1, D, 'A');
    await h.roster(e1, '2026-10-20', 'A');
    await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1001 });
    const A = h.db.get<{ id: number }>("SELECT id FROM shift_templates WHERE code = 'A'")!.id;
    await h.req('PUT', `/api/shifts/${A}`, { name: 'A Shift', start: '08:00', end: '16:00', lateGrace: 5, earlyGrace: 5, breakMinutes: 60, isActive: true, applyFuture: true });
    const past = h.db.get<any>('SELECT scheduled_start_at FROM shift_instances WHERE employee_id = ? AND shift_date = ?', e1, D);
    const fut = h.db.get<any>("SELECT scheduled_start_at FROM shift_instances WHERE employee_id = ? AND shift_date = '2026-10-20'", e1);
    expect(past.scheduled_start_at).toBe(lk(D, '07:00'));
    expect(fut.scheduled_start_at).toBe(lk('2026-10-20', '08:00'));
  });

  it('roster import: dry-run plan, then apply with a reason', async () => {
    const { h, e1, e2 } = await fixture();
    const grid = [['Employee ID', 'Name', '2026-10-20', '2026-10-21', '2026-10-22'], ['E001', 'Nimal', 'A', 'B', 'OFF'], ['E002', 'Kasun', 'C', 'X', ''], ['E999', '?', 'A', '', '']];
    const dry = await h.req('POST', '/api/roster/import', { grid, fileName: 'oct.csv' });
    expect(dry.json.plan).toMatchObject({ changeCount: 4, errorCount: 2, unchanged: 0 }); // OFF is a roster code: the day gets marked OFF
    expect((await h.req('POST', '/api/roster/import', { grid, apply: true, reason: '' })).status).toBe(400);
    const ap = await h.req('POST', '/api/roster/import', { grid, fileName: 'oct.csv', apply: true, reason: 'October roster' });
    expect(ap.json.applied).toMatchObject({ added: 3 });
    const roster = await h.req('GET', '/api/roster?from=2026-10-20&to=2026-10-22');
    expect(roster.json.instances.map((i: any) => `${i.employee_id}:${i.shift_date}:${i.shift_code}`).sort()).toEqual([`${e1}:2026-10-20:A`, `${e1}:2026-10-21:B`, `${e2}:2026-10-20:C`].sort());
    expect(roster.json.marks).toEqual([{ employee_id: e1, mark_date: '2026-10-22', code: 'OFF' }]);
  });

  it('default shift assignment generates future instances', async () => {
    const { h, e1 } = await fixture();
    const B = h.db.get<{ id: number }>("SELECT id FROM shift_templates WHERE code = 'B'")!.id;
    await h.req('PUT', `/api/employees/${e1}`, { code: 'E001', name: 'Nimal Perera', currency: 'LKR', defaultShiftId: B, timezone: 'Asia/Colombo', chatId: String(CHAT), threadId: '1001' });
    expect(h.db.get('SELECT COUNT(*) AS n FROM shift_instances WHERE employee_id = ? AND shift_code = ?', e1, 'B')).toEqual({ n: 14 });
    expect(h.db.get('SELECT MIN(shift_date) AS d FROM shift_instances WHERE employee_id = ?', e1)).toEqual({ d: D2 });
  });
});

describe('missing punches and the cron job', () => {
  it('test 8: missing clock-out and no-shows are detected as time passes', async () => {
    const { h, e1, e2 } = await fixture();
    await h.roster(e1, D, 'A');
    await h.roster(e2, D, 'A');
    await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1001 });
    await h.cron(lk(D, '08:00'));
    expect((await h.session(e2, D))!.status).toBe('NOT_CLOCKED_IN');
    await h.cron(lk(D, '09:15'));
    expect((await h.session(e2, D))!.status).toBe('ABSENT');
    expect((await h.session(e1, D))!.status).toBe('WORKING');
    await h.cron(lk(D, '22:45'));
    expect((await h.session(e1, D))!.status).toBe('WORKING'); // missing clock out: 16 h after clock in = 23:00
    await h.cron(lk(D, '23:15'));
    expect((await h.session(e1, D))).toMatchObject({ status: 'INCOMPLETE', missing: 'MISSING_OUT' });
    const ex = await h.req('GET', '/api/exceptions?status=OPEN');
    expect(ex.json.rows.map((x: any) => x.code).sort()).toEqual(['MISSING_CLOCK_OUT', 'NO_SHOW']);
  });

  it('test 9: unended break', async () => {
    const { h, e1 } = await fixture();
    await h.roster(e1, D, 'A');
    await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1001 });
    await h.send({ text: 'BREAK', ts: lk(D, '11:00'), thread: 1001 });
    await h.cron(lk(D, '13:05'));
    expect((await h.session(e1, D))).toMatchObject({ status: 'ON_BREAK', missing: 'BREAK_NOT_ENDED' });
    const out = await h.send({ text: 'OUT', ts: lk(D, '15:00'), thread: 1001 });
    expect(out.json.codes).toEqual(['CLOCK_OUT_DURING_BREAK']);
    expect((await h.session(e1, D))).toMatchObject({ status: 'INCOMPLETE', net_worked_ms: null, open_break_count: 1 });
  });

  it('test 14: invalid transitions are stored, flagged and answered by the bot', async () => {
    const { h, e1 } = await fixture();
    await h.roster(e1, D, 'A');
    const b = await h.send({ text: 'BREAK', ts: lk(D, '06:50'), thread: 1001 });
    expect(b.json.codes).toEqual(['BREAK_BEFORE_CLOCK_IN']);
    expect(h.tg.filter((c) => c.method === 'sendMessage').at(-1)?.body.text).toMatch(/not counted/);
    await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1001 });
    await h.send({ text: 'OUT', ts: lk(D, '15:00'), thread: 1001 });
    const late = await h.send({ text: 'IN', ts: lk(D, '15:10'), thread: 1001 });
    expect(late.json.codes).toEqual(['PUNCH_AFTER_COMPLETED']);
    const ev = h.db.rows<any>('SELECT event_type, sm_result FROM attendance_events WHERE employee_id = ? ORDER BY event_ts', e1);
    expect(ev.map((e) => e.sm_result)).toEqual(['BREAK_BEFORE_CLOCK_IN', null, null, 'PUNCH_AFTER_COMPLETED']);
  });
});

describe('admin corrections and audit (test 16)', () => {
  it('adds a missing OUT and voids a wrong event; raw data stays untouched', async () => {
    const { h, e1 } = await fixture();
    await h.roster(e1, D, 'A');
    await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1001 });
    const wrong = await h.send({ text: 'OUT', ts: lk(D, '08:00'), thread: 1001 });
    h.now(lk(D2, '09:00'));
    const evId = h.db.get<{ id: number }>("SELECT id FROM attendance_events WHERE event_type = 'CLOCK_OUT'")!.id;
    expect((await h.req('POST', `/api/sessions/${e1}/${D}/adjustments`, { action: 'VOID_EVENT', targetEventId: evId, reason: 'x' })).status).toBe(400); // reason too short
    expect((await h.req('POST', `/api/sessions/${e1}/${D}/adjustments`, { action: 'VOID_EVENT', targetEventId: evId, reason: 'Sent OUT by mistake' })).status).toBe(200);
    const add = await h.req('POST', `/api/sessions/${e1}/${D}/adjustments`, { action: 'ADD_EVENT', eventType: 'CLOCK_OUT', ts: lk(D, '15:02'), reason: 'Supervisor confirmed 15:02' });
    expect(add.status).toBe(200);
    expect(add.json.after).toMatchObject({ status: 'ON_TIME', actual_out: '2026-10-15 15:02:00' });
    expect((await h.session(e1, D))!.adjusted).toBe(1);
    expect(h.db.get('SELECT raw_text FROM telegram_messages WHERE update_id = ?', wrong.updateId)).toEqual({ raw_text: 'OUT' });
    expect(h.db.rows("SELECT action FROM audit_logs WHERE action = 'ATTENDANCE_ADJUSTED'")).toHaveLength(2);
    // raw data and audit log cannot be rewritten even with direct SQL
    expect(() => h.db.x("UPDATE telegram_messages SET raw_text = 'IN'")).toThrow(/immutable/);
    expect(() => h.db.x('DELETE FROM audit_logs')).toThrow(/append-only/);
    expect(() => h.db.x('UPDATE attendance_events SET event_ts = 0')).toThrow(/immutable/);
  });

  it('edit = delete the old punch + add the corrected one in one step; both are traceable', async () => {
    const { h, e1 } = await fixture();
    await h.roster(e1, D, 'A');
    await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1001 });
    await h.send({ text: 'OUT', ts: lk(D, '13:00'), thread: 1001 });
    h.now(lk(D2, '09:00'));
    const evId = h.db.get<{ id: number }>("SELECT id FROM attendance_events WHERE event_type = 'CLOCK_OUT'")!.id;
    expect((await h.req('POST', `/api/sessions/${e1}/${D}/adjustments`, { action: 'EDIT_EVENT', targetEventId: evId, eventType: 'CLOCK_OUT', ts: lk(D, '13:00'), reason: 'No real change here' })).status).toBe(400);
    const r = await h.req('POST', `/api/sessions/${e1}/${D}/adjustments`, { action: 'EDIT_EVENT', targetEventId: evId, eventType: 'CLOCK_OUT', ts: lk(D, '15:05'), reason: 'Supervisor confirmed 15:05' });
    expect(r.status).toBe(200);
    expect(r.json.after).toMatchObject({ status: 'ON_TIME', actual_out: '2026-10-15 15:05:00' });
    const adj = h.db.rows<any>('SELECT action, target_event_id, after_json IS NOT NULL AS done FROM attendance_adjustments ORDER BY id');
    expect(adj).toEqual([{ action: 'VOID_EVENT', target_event_id: evId, done: 1 }, { action: 'ADD_EVENT', target_event_id: evId, done: 1 }]);
    expect((await h.req('POST', `/api/sessions/${e1}/${D}/adjustments`, { action: 'EDIT_EVENT', targetEventId: evId, eventType: 'CLOCK_OUT', ts: lk(D, '15:06'), reason: 'Second edit of old one' })).status).toBe(400);
  });

  it('editing an exception can fix attendance in one step', async () => {
    const { h, e1 } = await fixture();
    await h.roster(e1, D, 'A');
    await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1001 });
    await h.cron(lk(D, '23:30'));
    const ex = (await h.req('GET', '/api/exceptions?code=MISSING_CLOCK_OUT')).json.rows[0];
    const fix = (await h.req('GET', `/api/exceptions/${ex.id}/fix`)).json.fix;
    expect(fix).toMatchObject({ employeeId: e1, workDate: D, type: 'CLOCK_OUT', ts: lk(D, '15:00'), on: true });
    const r = await h.req('PUT', `/api/exceptions/${ex.id}`, { status: 'RESOLVED', note: 'confirmed', fix: { employeeId: e1, workDate: D, eventType: 'CLOCK_OUT', ts: fix.ts, reason: fix.reason.en } });
    expect(r.status).toBe(200);
    expect((await h.session(e1, D))!.status).toBe('ON_TIME');
    expect(h.db.get('SELECT status, handled_by FROM attendance_exceptions WHERE id = ?', ex.id)).toEqual({ status: 'RESOLVED', handled_by: 'owner' });
  });

  it('real-world messages with admin-entered keywords and reading rules: label lines skipped, break remark shown', async () => {
    const { h, e1 } = await fixture();
    expect((await h.req('PUT', '/api/settings/keywords', { keywords: TEST_KEYWORDS })).status).toBe(200);
    expect((await h.req('PUT', '/api/settings/parser', TEST_PARSER)).status).toBe(200);
    await h.roster(e1, D, 'A');
    const a = await h.send({ text: 'Clocked in\nAgent: Nimal\nDate: 15/10/2026', ts: lk(D, '06:58'), thread: 1001 });
    expect(a.json.status).toBe('PROCESSED');
    const b = await h.send({ text: 'Name: Nimal\nLunch Break - 60 mins', ts: lk(D, '11:00'), thread: 1001 });
    expect(b.json.status).toBe('PROCESSED');
    await h.send({ text: 'back', ts: lk(D, '11:40'), thread: 1001 });
    await h.send({ text: 'CS Name: Nimal\nWC', ts: lk(D, '13:00'), thread: 1001 });
    await h.send({ text: 'Back', ts: lk(D, '13:07'), thread: 1001 });
    await h.send({ text: 'Done for the day - Nimal', ts: lk(D, '15:01'), thread: 1001 });
    const s = (await h.session(e1, D))!;
    expect([s.actual_in_at, s.actual_out_at, s.break_count]).toEqual([lk(D, '06:58'), lk(D, '15:01'), 2]);
    const br = await h.req('GET', `/api/breaks?from=${D}&to=${D}`);
    expect(br.json.breaks.map((x: { remark: string }) => x.remark)).toEqual(['Lunch Break - 60 mins', 'WC']);
    const t = await h.send({ text: 'IN 08:30', ts: lk(D, '15:05'), thread: 1001 });
    expect(t.json.status).toBe('PENDING_REVIEW');
  });

  it('typed time accepted when the review rule is off: Telegram time is recorded, the typed time is listed for follow-up', async () => {
    const { h, e1 } = await fixture();
    expect((await h.req('PUT', '/api/settings/keywords', { keywords: TEST_KEYWORDS })).status).toBe(200);
    const pr = await h.req('PUT', '/api/settings/parser', { ...TEST_PARSER, typedTimeReview: false });
    expect(pr.json).toEqual({ ok: true });
    await h.roster(e1, D, 'A');
    const r = await h.send({ text: 'clock in\nAgent: Test-02\nTime:12.15', ts: lk(D, '07:03'), thread: 1001 });
    expect(r.json.status).toBe('PROCESSED');
    await h.flush();
    expect((await h.session(e1, D))!.actual_in_at).toBe(lk(D, '07:03'));
    const ex = h.db.get<{ code: string; detail: string }>("SELECT code, detail FROM attendance_exceptions WHERE code = 'TYPED_TIME'")!;
    expect(JSON.parse(ex.detail).zh).toContain('12.15');
    const reply = h.tg.filter((t) => t.method === 'sendMessage').pop()!.body as { text: string };
    expect(reply.text).toContain('07:03');
    expect(reply.text).toContain('12.15');
  });

  it('re-parses pending messages after the keyword list changes', async () => {
    const { h, e1 } = await fixture();
    await h.roster(e1, D, 'A');
    expect((await h.send({ text: 'hello', ts: lk(D, '07:00'), thread: 1001 })).json.status).toBe('IGNORED');
    expect((await h.send({ text: 'clock', ts: lk(D, '07:01'), thread: 1001 })).json.status).toBe('PENDING_REVIEW');
    await h.req('PUT', '/api/settings/keywords', { keywords: { CLOCK_IN: ['IN', 'CLOCK IN', 'clock'], BREAK_START: ['BREAK'], BREAK_END: ['RESUME'], CLOCK_OUT: ['OUT'] } });
    const r = await h.req('POST', '/api/messages/reparse');
    expect(r.json.count).toBe(1);
    expect((await h.session(e1, D))!.actual_in_at).toBe(lk(D, '07:01'));
  });
});

describe('security (test 17)', () => {
  it('API requires a session', async () => {
    const h = new Harness();
    for (const p of ['/api/meta', '/api/attendance?from=2026-10-01&to=2026-10-02', '/api/employees', '/api/bots', '/api/audit']) {
      expect((await h.req('GET', p)).status).toBe(401);
    }
    expect((await h.req('POST', '/api/employees', { code: 'X', name: 'X' })).status).toBe(401);
  });

  it('wrong password is rejected and 5 failures lock the account', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(lk(D, '05:00'));
    const h = new Harness();
    await h.createAdmin();
    for (let i = 0; i < 5; i++) expect((await h.req('POST', '/api/auth/login', { username: 'owner', password: 'nope' })).status).toBe(401);
    expect((await h.req('POST', '/api/auth/login', { username: 'owner', password: 'correct-horse-battery' })).status).toBe(423);
    h.now(lk(D, '05:16'));
    expect((await h.req('POST', '/api/auth/login', { username: 'owner', password: 'correct-horse-battery' })).status).toBe(200);
    expect(h.db.rows("SELECT action FROM audit_logs WHERE action LIKE 'ADMIN_%'").map((r: any) => r.action)).toContain('ADMIN_LOCKED');
  });

  it('viewer accounts are read-only; cross-origin writes are rejected; logout ends the session', async () => {
    const { h } = await fixture();
    await h.createAdmin('auditor', 'viewer-password-123', 'viewer');
    await h.login('auditor', 'viewer-password-123');
    expect((await h.req('GET', '/api/employees')).status).toBe(200);
    expect((await h.req('POST', '/api/employees', { code: 'E9', name: 'X' })).status).toBe(403);
    await h.login();
    expect((await h.req('POST', '/api/currencies', { code: 'SGD' }, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await h.req('POST', '/api/currencies', { code: 'SGD' }, { origin: 'https://att.example.com' })).status).toBe(200);
    await h.req('POST', '/api/auth/logout');
    h.cookie = h.cookie || 'att_session=stale';
    expect((await h.req('GET', '/api/meta')).status).toBe(401);
  });

  it('bot tokens are encrypted at rest, never returned, and masked in the audit log', async () => {
    const { h } = await fixture();
    const row = h.db.get<any>("SELECT token_ciphertext FROM telegram_bots WHERE currency_code = 'LKR'");
    expect(row.token_ciphertext).toMatch(/^v1:/);
    expect(row.token_ciphertext).not.toContain('AAH');
    const bots = await h.req('GET', '/api/bots');
    expect(JSON.stringify(bots.json)).not.toContain('AAHxxx');
    expect(bots.json.rows.find((b: any) => b.currency === 'LKR')).toMatchObject({ status: 'ACTIVE', tokenSource: 'stored', tokenLast4: 'xxxx' });
    const audit = h.db.rows<any>("SELECT after_json FROM audit_logs WHERE action = 'BOT_WEBHOOK_SET'");
    expect(audit[0].after_json).toContain('••••');
    expect(audit[0].after_json).not.toContain('AAH');
    const setWebhook = h.tg.find((c) => c.method === 'setWebhook')!;
    expect(setWebhook.body.allowed_updates).toEqual(['message', 'edited_message', 'callback_query']);
    expect(String(setWebhook.body.secret_token)).toMatch(/^[A-Za-z0-9_-]{40,}$/);
  });

  it('deleting a currency in use is refused', async () => {
    const { h } = await fixture();
    expect((await h.req('DELETE', '/api/currencies/LKR')).status).toBe(409);
    expect((await h.req('DELETE', '/api/currencies/USD')).status).toBe(200);
  });
});

describe('dashboard queries', () => {
  it('filters, paging, exports and the polling version', async () => {
    const { h, e1, e2 } = await fixture();
    for (const e of [e1, e2]) await h.roster(e, D, 'A');
    await h.send({ text: 'IN', ts: lk(D, '07:30'), thread: 1001 });
    await h.send({ text: 'IN', ts: lk(D, '06:59'), thread: 1002 });
    const v1 = (await h.req('GET', '/api/version')).json.v;
    await h.send({ text: 'OUT', ts: lk(D, '15:00'), thread: 1002 });
    expect((await h.req('GET', '/api/version')).json.v).toBeGreaterThan(v1);
    const late = await h.req('GET', `/api/reports?from=${D}&to=${D}&status=WORKING`);
    expect(late.json).toMatchObject({ mode: 'detail', total: 1 });
    const q = await h.req('GET', `/api/attendance?from=${D}&to=${D}&q=kasun`);
    expect(q.json.rows.map((r: any) => r.employee_code)).toEqual(['E002']);
    const p2 = await h.req('GET', `/api/attendance?from=${D}&to=${D}&size=10&page=1&sort=lateMin&dir=-1`);
    expect(p2.json.rows[0].employee_code).toBe('E001');
    const exp = await h.req('GET', `/api/attendance/export?from=${D}&to=${D}`);
    expect(exp.json.rows).toHaveLength(2);
    // the downloaded report carries each day's punches, so a row opens the same popup offline
    const sid = exp.json.rows.find((r: any) => r.employee_code === 'E002').session_id;
    expect(exp.json.detail.events.filter((ev: any) => ev.session_id === sid).map((ev: any) => [ev.event_type, ev.raw_text])).toEqual([['CLOCK_IN', 'IN'], ['CLOCK_OUT', 'OUT']]);
    expect(exp.json.detail).toMatchObject({ breaks: [], otMarks: [], otQuestions: [] });
    expect(exp.json.detail.quotas).toHaveLength(2);
    // one employee only (the popup's Export HTML)
    const one = await h.req('GET', `/api/attendance/export?from=${D}&to=${D}&emp=${e2}`);
    expect(one.json.rows.map((r: any) => r.employee_code)).toEqual(['E002']);
    expect(one.json.detail.events.every((ev: any) => ev.session_id === sid)).toBe(true);
    expect((await h.req('GET', `/api/reports/export?from=${D}&to=${D}&emp=${e2}`)).json.rows.map((r: any) => r.employee_code)).toEqual(['E002']);
    expect((await h.req('GET', `/api/breaks/export?from=${D}&to=${D}&emp=${e2}`)).status).toBe(200);
    const ov = await h.req('GET', `/api/overview?date=${D}`);
    expect(ov.json).toMatchObject({ totalEmployees: 2, expected: 2, late: 1, lateMin: 30, startedPresent: 2, started: 2 });
    const meta = await h.req('GET', '/api/meta');
    expect(meta.json.employees.map((e: any) => e.thread)).toEqual([1001, 1002]);
  });
});

describe('admin accounts', () => {
  it('first admin from the setup page: needs SETUP_CODE, works once, then closes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(lk(D, '05:00'));
    const h = new Harness();
    expect((await h.req('GET', '/api/auth/setup-status')).json).toEqual({ needsSetup: true, setupEnabled: false });
    expect((await h.req('POST', '/api/auth/setup', { code: 'x', username: 'owner', password: 'long-enough-pw' })).status).toBe(403);
    h.env.SETUP_CODE = 'my-setup-code';
    expect((await h.req('POST', '/api/auth/setup', { code: 'wrong', username: 'owner', password: 'long-enough-pw' })).status).toBe(401);
    const ok = await h.req('POST', '/api/auth/setup', { code: 'my-setup-code', username: 'owner', password: 'long-enough-pw' });
    expect(ok.status).toBe(200);
    expect((await h.req('GET', '/api/auth/me')).json).toMatchObject({ username: 'owner', role: 'admin' }); // signed in
    expect((await h.req('GET', '/api/auth/setup-status')).json.needsSetup).toBe(false);
    expect((await h.req('POST', '/api/auth/setup', { code: 'my-setup-code', username: 'intruder', password: 'long-enough-pw' })).status).toBe(409);
    expect(h.db.get('SELECT COUNT(*) AS n FROM admin_users')).toEqual({ n: 1 });
  });

  it('admins add, reset and disable accounts; the last admin and yourself are protected', async () => {
    const { h } = await fixture();
    expect((await h.req('POST', '/api/admins', { username: 'alice', password: 'alice-password-1', role: 'viewer' })).status).toBe(200);
    expect((await h.req('POST', '/api/admins', { username: 'alice', password: 'alice-password-1', role: 'viewer' })).status).toBe(409);
    const list = (await h.req('GET', '/api/admins')).json;
    const me = list.rows.find((r: any) => r.username === 'owner');
    const alice = list.rows.find((r: any) => r.username === 'alice');
    expect(JSON.stringify(list)).not.toContain('pbkdf2'); // hashes are never returned
    expect((await h.req('PUT', `/api/admins/${me.id}`, { role: 'viewer', isActive: true })).status).toBe(400);
    expect((await h.req('PUT', `/api/admins/${alice.id}`, { role: 'viewer', isActive: true, password: 'new-alice-pass-2' })).status).toBe(200);
    await h.login('alice', 'new-alice-pass-2');
    expect((await h.req('POST', '/api/admins', { username: 'bob', password: 'bob-password-12', role: 'admin' })).status).toBe(403);
    await h.login();
    expect((await h.req('PUT', `/api/admins/${alice.id}`, { role: 'viewer', isActive: false })).status).toBe(200);
    expect((await h.req('POST', '/api/auth/login', { username: 'alice', password: 'new-alice-pass-2' })).status).toBe(401);
    expect(h.db.rows("SELECT action FROM audit_logs WHERE action LIKE 'ADMIN_USER_%'").length).toBe(3);
  });
});

describe('migration 0003 (roster-only shifts)', () => {
  it('removes future auto-generated shifts and keeps roster shifts; editing an employee keeps shifts untouched', async () => {
    const { h, e1, e2 } = await fixture(Date.now()); // migration uses the real "today"
    const B = h.db.get<{ id: number }>("SELECT id FROM shift_templates WHERE code = 'B'")!.id;
    await h.req('PUT', `/api/employees/${e1}`, { code: 'E001', name: 'Nimal Perera', currency: 'LKR', defaultShiftId: B, timezone: 'Asia/Colombo', chatId: String(CHAT), threadId: '1001' });
    expect(h.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM shift_instances WHERE source = 'ASSIGNMENT'")!.n).toBe(14);
    const future = h.db.get<{ d: string }>("SELECT MAX(shift_date) AS d FROM shift_instances")!.d;
    await h.roster(e2, future, 'C');
    const { readFileSync } = await import('node:fs');
    h.db.sqlite.exec(readFileSync('migrations/0003_roster_only_shifts.sql', 'utf8'));
    expect(h.db.get('SELECT COUNT(*) AS n FROM shift_instances WHERE source = ?', 'ASSIGNMENT')).toEqual({ n: 0 });
    expect(h.db.get('SELECT shift_code FROM shift_instances WHERE employee_id = ?', e2)).toEqual({ shift_code: 'C' });
    expect(h.db.get('SELECT default_shift_id FROM employees WHERE id = ?', e1)).toEqual({ default_shift_id: null });
    // the dashboard no longer sends defaultShiftId: saving must not create assignments
    await h.req('PUT', `/api/employees/${e2}`, { code: 'E002', name: 'Kasun S', currency: 'LKR', timezone: 'Asia/Colombo', chatId: String(CHAT), threadId: '1002' });
    expect(h.db.get('SELECT COUNT(*) AS n FROM employee_shift_assignments WHERE employee_id = ?', e2)).toEqual({ n: 0 });
    expect((await h.req('POST', '/api/employees', { code: 'Test 1', name: 'x', timezone: 'Asia/Colombo' })).json.message.zh).toMatch(/不能有空格/);
  });
});

describe('chat id input', () => {
  it('a group id copied from a message link (without -100) is normalised', async () => {
    const { h } = await fixture();
    const r = await h.req('POST', '/api/employees', { code: 'T3', name: 'Test 3', currency: 'LKR', timezone: 'Asia/Colombo', chatId: '2233445566', threadId: '28' });
    expect(r.status).toBe(200);
    expect(h.db.get('SELECT chat_id FROM telegram_topic_mappings WHERE message_thread_id = 28')).toEqual({ chat_id: CHAT });
    expect((await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 28 })).json.status).toBe('PROCESSED');
  });
});

describe('bot shared with another system (one webhook per bot at Telegram)', () => {
  const TBC = 'https://tbc-csteam.pages.dev/api/telegram-webhook/lkr';
  const BOT = '700000001'; // LKR bot of the fixture
  const tbcTakesBot = (h: Harness) => h.webhooks.set(BOT, TBC);
  const deletes = (h: Harness) => h.tg.filter((t) => t.method === 'deleteWebhook').length;

  it('clean leaves another system\'s webhook untouched', async () => {
    const { h } = await fixture();
    tbcTakesBot(h);
    const r = await h.req('POST', '/api/bots/LKR/clean');
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ webhook: 'other', url: TBC, webhookRemoved: false });
    expect(h.webhooks.get(BOT)).toBe(TBC);
    expect(deletes(h)).toBe(0);
    expect(h.db.get("SELECT status FROM telegram_bots WHERE currency_code = 'LKR'")).toEqual({ status: 'NOT_SET' });
  });

  it('clean removes the webhook when it points at oc-attendance', async () => {
    const { h } = await fixture();
    const r = await h.req('POST', '/api/bots/LKR/clean');
    expect(r.json).toMatchObject({ webhook: 'removed', webhookRemoved: true });
    expect(h.webhooks.has(BOT)).toBe(false);
  });

  it('clean stops (keeps the token) when Telegram cannot be reached, unless forced', async () => {
    const { h } = await fixture();
    h.failing.add('getWebhookInfo');
    const r = await h.req('POST', '/api/bots/LKR/clean', {});
    expect(r.status).toBe(502);
    expect(r.json.error).toBe('TELEGRAM_UNREACHABLE');
    expect(h.db.get("SELECT status FROM telegram_bots WHERE currency_code = 'LKR'")).toEqual({ status: 'ACTIVE' });
    const f = await h.req('POST', '/api/bots/LKR/clean', { force: true });
    expect(f.status).toBe(200);
    expect(f.json.webhook).toBe('unreachable');
  });

  it('stop leaves another system\'s webhook untouched', async () => {
    const { h } = await fixture();
    tbcTakesBot(h);
    const r = await h.req('POST', '/api/bots/LKR/stop');
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ webhook: 'other', url: TBC });
    expect(h.webhooks.get(BOT)).toBe(TBC);
    expect(h.db.get("SELECT status FROM telegram_bots WHERE currency_code = 'LKR'")).toEqual({ status: 'DISABLED' });
  });

  it('start and rotate refuse to take the bot back from another system', async () => {
    const { h } = await fixture();
    await h.req('POST', '/api/bots/LKR/stop');
    tbcTakesBot(h);
    const s = await h.req('POST', '/api/bots/LKR/start');
    expect(s.status).toBe(409);
    expect(s.json.error).toBe('BOT_IN_USE');
    expect((await h.req('POST', '/api/bots/LKR/rotate')).status).toBe(409);
    expect(h.webhooks.get(BOT)).toBe(TBC);
  });

  it('saving a bot that belongs to another system needs explicit confirmation', async () => {
    const { h } = await fixture();
    h.webhooks.set('700000005', TBC);
    const body = { token: `700000005:AAH${'y'.repeat(32)}`, webhookUrl: 'https://att.example.com/api/telegram/webhook/usd' };
    const r = await h.req('PUT', '/api/bots/USD', body);
    expect(r.status).toBe(409);
    expect(r.json).toMatchObject({ error: 'BOT_IN_USE', url: TBC });
    expect(h.webhooks.get('700000005')).toBe(TBC);
    expect(h.db.get("SELECT status FROM telegram_bots WHERE currency_code = 'USD'")).toEqual({ status: 'NOT_SET' });
    const f = await h.req('PUT', '/api/bots/USD', { ...body, force: true });
    expect(f.status).toBe(200);
    expect(h.webhooks.get('700000005')).toBe(body.webhookUrl);
  });

  it('deleting a currency never removes another system\'s webhook', async () => {
    const { h } = await fixture();
    await h.setupBot('USD', 700000006);
    h.webhooks.set('700000006', TBC);
    expect((await h.req('DELETE', '/api/currencies/USD')).status).toBe(200);
    expect(h.webhooks.get('700000006')).toBe(TBC);
  });
});

describe('one bot for several currencies', () => {
  const TOK = `700000001:AAH${'x'.repeat(32)}`; // the fixture's LKR bot
  const save = (h: Harness, code: string, tok = TOK) => h.req('PUT', `/api/bots/${code}`, { token: tok, webhookUrl: `https://att.example.com/api/telegram/webhook/${code.toLowerCase()}` });
  const row = (h: Harness, code: string) => h.db.get<Record<string, any>>('SELECT status, tg_bot_id, webhook_url, tg_url FROM telegram_bots WHERE currency_code = ?', code)!;
  const sets = (h: Harness) => h.tg.filter((t) => t.method === 'setWebhook').length;

  it('a bot set up under one currency also records employees of currencies that have no bot of their own', async () => {
    const { h } = await fixture(); // only the LKR bot is set up
    const m = await h.employee('M001', 'Myr Person', 1101, 'MYR');
    await h.roster(m, D, 'A');
    expect((await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1101, code: 'LKR' })).json.status).toBe('PROCESSED');
  });

  it('every currency can save the same bot; nothing is reconnected at Telegram', async () => {
    const { h } = await fixture();
    const before = sets(h);
    expect((await save(h, 'MYR')).status).toBe(200);
    expect((await save(h, 'USD')).status).toBe(200);
    expect(sets(h)).toBe(before); // already connected to oc-attendance: no setWebhook
    expect(row(h, 'MYR')).toMatchObject({ status: 'ACTIVE', tg_bot_id: 700000001 });
    expect(h.webhooks.get('700000001')).toContain('/webhook/lkr');
    const list = (await h.req('GET', '/api/bots')).json.rows;
    expect(new Set(list.map((x: any) => x.username))).toEqual(new Set(['att_700000001_bot']));
    expect(new Set(list.map((x: any) => x.webhookUrl)).size).toBe(1);
    const m = await h.employee('M002', 'Myr Two', 1102, 'MYR');
    await h.roster(m, D, 'A');
    expect((await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1102 })).json.status).toBe('PROCESSED');
    expect((await h.req('POST', '/api/bots/MYR/check')).json.lastError).toBeNull();
  });

  it('each currency is stopped and started on its own', async () => {
    const { h, e1 } = await fixture();
    await save(h, 'MYR');
    const m = await h.employee('M003', 'Myr Three', 1104, 'MYR');
    for (const e of [e1, m]) await h.roster(e, D, 'A');
    expect((await h.req('POST', '/api/bots/MYR/stop')).json.webhook).toBe('kept');
    expect((await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1104 })).json.status).toBe('IGNORED_CURRENCY_STOPPED');
    expect((await h.send({ text: 'IN', ts: lk(D, '07:01'), thread: 1001 })).json.status).toBe('PROCESSED'); // LKR unaffected
    expect((await h.req('POST', '/api/bots/MYR/start')).status).toBe(200);
    expect((await h.req('POST', '/api/bots/LKR/stop')).json.webhook).toBe('kept'); // MYR still runs on it
    expect((await h.send({ text: 'IN', ts: lk(D, '07:02'), thread: 1104 })).json.status).toBe('PROCESSED');
    expect((await h.send({ text: 'OUT', ts: lk(D, '15:00'), thread: 1001 })).json.status).toBe('IGNORED_CURRENCY_STOPPED');
    expect((await h.req('POST', '/api/bots/MYR/stop')).json.webhook).toBe('removed'); // nobody runs on it any more
    expect(h.webhooks.has('700000001')).toBe(false);
    expect((await h.req('POST', '/api/bots/MYR/start')).status).toBe(200); // explicit admin action reconnects
    expect((await h.send({ text: 'OUT', ts: lk(D, '15:01'), thread: 1104, code: 'MYR' })).json.status).toBe('PROCESSED');
  });

  it('switching or cleaning one currency never touches the others and never reconnects the old bot', async () => {
    const { h } = await fixture();
    await save(h, 'MYR');
    await save(h, 'USD');
    const m = await h.employee('M004', 'Myr Four', 1105, 'MYR');
    const u = await h.employee('U004', 'Usd Four', 1106, 'USD');
    for (const e of [m, u]) await h.roster(e, D, 'A');
    // LKR moves to a new bot: the old bot stays as it is (still used by MYR and USD), nothing re-registered for it
    const before = sets(h);
    expect((await save(h, 'LKR', `700000008:AAH${'q'.repeat(32)}`)).json.oldBot).toBe('kept');
    expect(sets(h)).toBe(before + 1); // only the NEW bot was connected
    expect(h.webhooks.get('700000001')).toContain('/webhook/lkr'); // old bot untouched
    expect((await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1105, secret: await h.secretFor('MYR') })).json.status).toBe('PROCESSED');
    // MYR is cleaned: USD keeps working, Telegram not touched
    expect((await h.req('POST', '/api/bots/MYR/clean')).json.webhook).toBe('kept');
    expect(h.webhooks.get('700000001')).toContain('/webhook/lkr');
    expect((await h.send({ text: 'IN', ts: lk(D, '07:01'), thread: 1106, secret: await h.secretFor('USD') })).json.status).toBe('PROCESSED');
    // the last currency using the old bot is cleaned: only now it is disconnected (it pointed at oc-attendance)
    expect((await h.req('POST', '/api/bots/USD/clean')).json.webhook).toBe('removed');
    expect(h.webhooks.has('700000001')).toBe(false);
    expect(h.webhooks.get('700000008')).toContain('/webhook/lkr'); // LKR's new bot unaffected
  });

  it('a currency can be saved again with the shared webhook URL the Edit dialog shows', async () => {
    const { h } = await fixture();
    await save(h, 'MYR');
    const shown = (await h.req('GET', '/api/bots')).json.rows.find((x: any) => x.currency === 'MYR').webhookUrl;
    expect(shown).toContain('/webhook/lkr'); // the group's URL, stored for LKR
    const r = await h.req('PUT', '/api/bots/MYR', { token: '', webhookUrl: shown });
    expect(r.status).toBe(200);
    // a currency with a DIFFERENT bot still cannot take that URL
    const other = await h.req('PUT', '/api/bots/USD', { token: `700000008:AAH${'q'.repeat(32)}`, webhookUrl: shown });
    expect(other.json.error).toBe('URL_TAKEN');
  });

  it('a new token (regenerated in BotFather) is saved for every currency using the bot', async () => {
    const { h } = await fixture();
    await save(h, 'MYR');
    await save(h, 'USD');
    const NEW = `700000001:AAH${'n'.repeat(28)}NEW4`;
    expect((await save(h, 'MYR', NEW)).status).toBe(200);
    const last4 = (await h.req('GET', '/api/bots')).json.rows.map((x: any) => [x.currency, x.tokenLast4]);
    expect(last4).toEqual([['LKR', 'NEW4'], ['MYR', 'NEW4'], ['USD', 'NEW4']]);
    // a cleaned currency is not part of the group any more and keeps nothing
    await h.req('POST', '/api/bots/USD/clean');
    expect((await save(h, 'LKR', `700000001:AAH${'m'.repeat(28)}MMM5`)).status).toBe(200);
    expect(h.db.get<{ token_last4: string | null }>("SELECT token_last4 FROM telegram_bots WHERE currency_code = 'USD'")!.token_last4).toBeNull();
    expect(h.db.get<{ token_last4: string }>("SELECT token_last4 FROM telegram_bots WHERE currency_code = 'MYR'")!.token_last4).toBe('MMM5');
  });
});

describe('the system uses one bot for every currency', () => {
  const NEW = `700000008:AAH${'q'.repeat(32)}`;
  const rows = (h: Harness) => h.db.rows<Record<string, any>>('SELECT currency_code, status, tg_bot_id, tg_url, token_last4 FROM telegram_bots ORDER BY currency_code');

  it('one save sets the bot for every currency, with one webhook /webhook/all; the previous bot is disconnected', async () => {
    const { h } = await fixture(); // LKR runs on bot 700000001 (older per-currency setup)
    const r = await h.req('PUT', '/api/bot', { token: NEW });
    expect(r.status).toBe(200);
    expect(r.json.released).toEqual([{ bot: 'att_700000001_bot', webhook: 'removed' }]);
    expect(h.webhooks.has('700000001')).toBe(false);
    expect(h.webhooks.get('700000008')).toBe('https://att.example.com/api/telegram/webhook/all');
    for (const x of rows(h)) expect(x).toMatchObject({ status: 'ACTIVE', tg_bot_id: 700000008, tg_url: 'https://att.example.com/api/telegram/webhook/all', token_last4: NEW.slice(-4) });
    // every currency's employees punch through the one webhook
    const m = await h.employee('M101', 'Myr One', 1201, 'MYR');
    await h.roster(m, D, 'A');
    const secret = await h.secretFor('USD'); // the same secret in every row
    expect(secret).toBe(await h.secretFor('LKR'));
    expect((await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1201, code: 'ALL', secret })).json.status).toBe('PROCESSED');
    expect((await h.send({ text: 'IN', ts: lk(D, '07:01'), thread: 1201, code: 'ALL', secret: 'wrong' })).status).toBe(401);
    // check refreshes every currency
    expect((await h.req('POST', '/api/bot/check')).json.ok).toBe(true);
  });

  it('a currency added later uses the bot straight away; each currency can still be stopped', async () => {
    const { h } = await fixture();
    await h.req('PUT', '/api/bot', { token: NEW });
    expect((await h.req('POST', '/api/currencies', { code: 'PKR', name: 'Pakistani Rupee' })).status).toBe(200);
    expect(rows(h).find((x) => x.currency_code === 'PKR')).toMatchObject({ status: 'ACTIVE', tg_bot_id: 700000008 });
    expect((await h.req('POST', '/api/currencies', { code: 'ALL' })).json.error).toBe('RESERVED');
    const p = await h.employee('P101', 'Pkr One', 1202, 'PKR');
    await h.roster(p, D, 'A');
    const secret = await h.secretFor('LKR');
    expect((await h.req('POST', '/api/bots/PKR/stop')).json.webhook).toBe('kept');
    expect((await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1202, code: 'ALL', secret })).json.status).toBe('IGNORED_CURRENCY_STOPPED');
    expect((await h.req('POST', '/api/bots/PKR/start')).status).toBe(200);
    expect((await h.send({ text: 'IN', ts: lk(D, '07:01'), thread: 1202, code: 'ALL', secret })).json.status).toBe('PROCESSED');
  });

  it('saving again with an empty token keeps the bot; remove clears every currency', async () => {
    const { h } = await fixture();
    await h.req('PUT', '/api/bot', { token: NEW });
    expect((await h.req('PUT', '/api/bot', { token: '' })).status).toBe(200);
    expect(new Set(rows(h).map((x) => x.tg_bot_id))).toEqual(new Set([700000008]));
    expect((await h.req('POST', '/api/bot/remove', {})).json.webhooks).toEqual([{ bot: 'att_700000008_bot', webhook: 'removed' }]);
    for (const x of rows(h)) expect(x).toMatchObject({ status: 'NOT_SET', tg_bot_id: null });
    expect((await h.req('PUT', '/api/bot', { token: '' })).json.error).toBe('TOKEN_REQUIRED');
  });

  it('with two different bots left over, an empty token is refused (the admin picks which bot to keep)', async () => {
    const { h } = await fixture();
    await h.req('PUT', '/api/bots/MYR', { token: NEW, webhookUrl: 'https://att.example.com/api/telegram/webhook/myr' });
    expect((await h.req('PUT', '/api/bot', { token: '' })).json.error).toBe('TOKEN_REQUIRED');
    expect((await h.req('PUT', '/api/bot', { token: `700000001:AAH${'x'.repeat(32)}` })).json.released).toEqual([{ bot: 'att_700000008_bot', webhook: 'removed' }]);
    expect(new Set(rows(h).map((x) => x.tg_bot_id))).toEqual(new Set([700000001]));
  });

  it('only the owner can set up or remove the bot', async () => {
    const { h } = await fixture();
    await h.createAdmin('helper', 'helper-password-1', 'admin', ['LKR']);
    await h.login('helper', 'helper-password-1');
    expect((await h.req('PUT', '/api/bot', { token: NEW })).status).toBe(403);
    expect((await h.req('POST', '/api/bot/remove', {})).status).toBe(403);
  });
});

describe('roster hides deactivated employees', () => {
  it('a deactivated employee disappears from the roster and its export, but keeps attendance history', async () => {
    const { h, e1, e2 } = await fixture();
    await h.roster(e1, D, 'A');
    await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1001 });
    const before = await h.req('GET', `/api/roster?from=${D}&to=${D}`);
    expect(before.json.employees.map((e: any) => e.employee_code)).toEqual(['E001', 'E002']);
    expect((await h.req('POST', `/api/employees/${e1}/deactivate`, { reason: 'Resigned' })).status).toBe(200);
    const after = await h.req('GET', `/api/roster?from=${D}&to=${D}`);
    expect(after.json.total).toBe(1);
    expect(after.json.employees.map((e: any) => e.id)).toEqual([e2]);
    expect((await h.req('GET', `/api/roster/export?from=${D}&to=${D}`)).json.employees.map((e: any) => e.id)).toEqual([e2]);
    expect((await h.session(e1, D))!.actual_in_at).toBe(lk(D, '07:00'));
  });
});

describe('scheduled punches (Telegram "Schedule message")', () => {
  const replies = (h: Harness) => h.tg.filter((x) => x.method === 'sendMessage').map((x) => String(x.body.text));
  it('are not counted, listed as a HIGH exception, and the bot replies with the configured text (can be switched off)', async () => {
    const { h, e1 } = await fixture();
    await h.roster(e1, D, 'A');
    const r = await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1001, scheduled: true });
    expect(r.json).toMatchObject({ status: 'REJECTED_IDENTITY', codes: ['SCHEDULED_MESSAGE'] });
    expect(h.db.get('SELECT COUNT(*) AS n FROM attendance_events')).toEqual({ n: 0 });
    expect(h.db.get<any>("SELECT severity, employee_id FROM attendance_exceptions WHERE code = 'SCHEDULED_MESSAGE'")).toEqual({ severity: 'HIGH', employee_id: e1 });
    expect(h.db.get<any>('SELECT processing_status, error_code FROM telegram_messages ORDER BY id DESC LIMIT 1')).toEqual({ processing_status: 'REJECTED_IDENTITY', error_code: 'SCHEDULED_MESSAGE' });
    expect(replies(h)).toEqual(['⚠️ 定时发送的消息不计入打卡，请本人即时打卡。谢谢']);
    // the text can be changed in Settings → Bot messages
    const { DEFAULT_BOT_TEXTS } = await import('../src/shared/codes');
    expect((await h.req('PUT', '/api/settings/bot-texts', { ...DEFAULT_BOT_TEXTS, scheduled: 'No scheduled punches please' })).status).toBe(200);
    await h.send({ text: 'BREAK', ts: lk(D, '10:00'), thread: 1001, scheduled: true });
    expect(replies(h).at(-1)).toBe('No scheduled punches please');
    // switched off: no reply, but still not counted and still listed
    expect((await h.req('PUT', '/api/settings/bot-switches', { early: true, late: true, scheduled: false })).status).toBe(200);
    expect((await h.req('GET', '/api/meta')).json.botSwitches).toEqual({ early: true, late: true, scheduled: false, incomplete: true, dayoff: true });
    const before = replies(h).length;
    await h.send({ text: 'OUT', ts: lk(D, '15:00'), thread: 1001, scheduled: true });
    expect(replies(h).length).toBe(before);
    expect(h.db.get<any>("SELECT COUNT(*) AS n FROM attendance_exceptions WHERE code = 'SCHEDULED_MESSAGE'").n).toBe(3);
    expect(h.db.get('SELECT COUNT(*) AS n FROM attendance_events')).toEqual({ n: 0 });
    // an ordinary punch still works
    expect((await h.send({ text: 'IN', ts: lk(D, '07:05'), thread: 1001 })).json.status).toBe('PROCESSED');
  });

  it('the OT questions can be switched off one by one', async () => {
    const { h, e1 } = await fixture();
    expect((await h.req('PUT', '/api/settings/bot-switches', { early: false, late: true, scheduled: true })).status).toBe(200);
    await h.roster(e1, D, 'A'); // 07:00–15:00
    await h.send({ text: 'IN', ts: lk(D, '06:00'), thread: 1001 }); // 1 h early
    expect(h.db.get<any>("SELECT COUNT(*) AS n FROM ot_questions WHERE kind = 'EARLY'").n).toBe(0);
    expect((await h.req('PUT', '/api/settings/bot-switches', { early: false, late: false, scheduled: true })).status).toBe(200);
    await h.cron(lk(D, '15:50'));
    expect(h.db.get<any>("SELECT COUNT(*) AS n FROM ot_questions WHERE kind = 'LATE'").n).toBe(0);
    expect((await h.req('PUT', '/api/settings/bot-switches', { early: false, late: true, scheduled: true })).status).toBe(200);
    await h.cron(lk(D, '16:00'));
    expect(h.db.get<any>("SELECT COUNT(*) AS n FROM ot_questions WHERE kind = 'LATE'").n).toBe(1);
  });
});

describe('incomplete working hours (question with buttons on clock out)', () => {
  const sent = (h: Harness) => h.tg.filter((x) => x.method === 'sendMessage');
  const texts = (h: Harness) => sent(h).map((x) => String(x.body.text));
  const q1 = (h: Harness) => h.db.get<any>('SELECT * FROM hours_questions ORDER BY id DESC LIMIT 1');
  const exN = (h: Harness, code: string) => h.db.get<any>('SELECT COUNT(*) AS n FROM attendance_exceptions WHERE code = ?', code).n;
  const outs = (h: Harness, e: number) => h.db.rows<any>("SELECT source, event_ts, is_voided FROM attendance_events WHERE employee_id = ? AND event_type = 'CLOCK_OUT' ORDER BY id", e);
  const Q = '⚠️ Incomplete working hours: your shift today is 07:00–15:00 — 8h including breaks. You worked 7h 40m. You should clock out at 15:20 — 20m short.\nDo you want to clock out now?';
  async function lateDay() {
    const f = await fixture();
    await f.h.roster(f.e1, D, 'A'); // 07:00–15:00 = 8 h
    await f.h.send({ text: 'IN', ts: lk(D, '07:20'), thread: 1001 }); // 20 min late → must stay until 15:20
    await f.h.send({ text: 'BREAK', ts: lk(D, '11:00'), thread: 1001 });
    await f.h.send({ text: 'RESUME', ts: lk(D, '12:00'), thread: 1001 });
    await f.h.send({ text: 'OUT', ts: lk(D, '15:00'), thread: 1001 });
    await f.h.flush();
    return f;
  }

  it('a late employee clocking out at the shift end gets the question with 3 buttons; on time gets the plain confirmation', async () => {
    const { h, e1, e2 } = await lateDay();
    const m = sent(h).at(-1)!;
    expect(m.body.text).toBe(`✅ Clock Out recorded · 15:00 (Sri Lanka time)\n\n${Q}`);
    const q = q1(h);
    expect(m.body.reply_markup).toEqual({ inline_keyboard: [[{ text: 'Yes', callback_data: `hq:${q.id}:y` }, { text: 'No', callback_data: `hq:${q.id}:n` }, { text: 'Forgot clock in', callback_data: `hq:${q.id}:f` }]] });
    expect(m.body.message_thread_id).toBe(1001);
    expect(q).toMatchObject({ employee_id: e1, work_date: D, out_at: lk(D, '15:00'), owner_tg_id: 5100000001, answer: null });
    expect(exN(h, 'INCOMPLETE_HOURS')).toBe(1);
    // e2: on time, out at the end → plain confirmation, no question, no exception
    await h.send({ text: 'IN', ts: lk(D, '06:58'), thread: 1002 });
    await h.send({ text: 'OUT', ts: lk(D, '15:00'), thread: 1002 });
    await h.flush();
    expect(sent(h).at(-1)!.body).not.toHaveProperty('reply_markup');
    expect(texts(h).at(-1)).toBe('✅ Clock Out recorded · 15:00 (Sri Lanka time)');
    expect(h.db.get<any>('SELECT COUNT(*) AS n FROM hours_questions').n).toBe(1);
    expect(exN(h, 'INCOMPLETE_HOURS')).toBe(1);
    void e2;
  });

  it('Yes = clock out stands; No = clock out cancelled (still working); answers can be changed', async () => {
    const { h, e1 } = await lateDay();
    const q = q1(h);
    const press = (c: string, at: string) => h.press({ data: `hq:${q.id}:${c}`, messageId: q.tg_message_id, fromId: 5100000001, name: 'Nimal', at: lk(D, at) });
    await press('y', '15:01');
    expect(q1(h).answer).toBe('YES');
    expect(texts(h).at(-1)).toBe('✅ Clock out confirmed at 15:00. Incomplete working hours recorded.');
    expect(h.tg.filter((x) => x.method === 'editMessageText').at(-1)!.body.text).toBe(`✅ Clock Out recorded · 15:00 (Sri Lanka time)\n\n${Q}\n\n✓ Yes · Nimal · 15:01`);
    expect(outs(h, e1)).toEqual([{ source: 'TELEGRAM', event_ts: lk(D, '15:00'), is_voided: 0 }]);
    expect(exN(h, 'INCOMPLETE_HOURS')).toBe(1);
    // change to No: the clock out is voided, the employee is working again, the exception goes away
    await press('c', '15:02');
    await press('n', '15:02');
    expect(q1(h).answer).toBe('NO');
    expect(texts(h).at(-1)).toBe('↩️ Clock out at 15:00 cancelled. Please continue working and clock out again at 15:20.');
    expect(outs(h, e1)).toEqual([{ source: 'TELEGRAM', event_ts: lk(D, '15:00'), is_voided: 1 }]);
    expect((await h.session(e1, D))!.status).toBe('WORKING');
    expect(exN(h, 'INCOMPLETE_HOURS')).toBe(0);
    expect(h.db.get<any>("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'HOURS_QUESTION_ANSWERED'").n).toBe(2);
    // …but the cancelled clock out is kept as a record
    const cx = h.db.get<any>("SELECT severity, status, source, detail FROM attendance_exceptions WHERE code = 'CLOCK_OUT_CANCELLED'");
    expect(cx).toMatchObject({ severity: 'LOW', status: 'OPEN', source: 'INGEST' });
    expect(JSON.parse(cx.detail).en).toBe('Nimal pressed "No" in Telegram: the 15:00 clock out was cancelled (due at 15:20, 20m short at the time); the employee kept working');
    // back to Yes: the clock out comes back
    await press('y', '15:03');
    expect(exN(h, 'CLOCK_OUT_CANCELLED')).toBe(0); // pressed by mistake: the record goes too
    expect(outs(h, e1).filter((x) => !x.is_voided)).toEqual([{ source: 'ADMIN', event_ts: lk(D, '15:00'), is_voided: 0 }]);
    expect(exN(h, 'INCOMPLETE_HOURS')).toBe(1);
    // No again, then the employee really completes the hours: plain confirmation, nothing short
    await press('n', '15:04');
    await h.send({ text: 'OUT', ts: lk(D, '15:21'), thread: 1001 });
    await h.flush();
    expect(texts(h).at(-1)).toBe('✅ Clock Out recorded · 15:21 (Sri Lanka time)');
    expect(exN(h, 'INCOMPLETE_HOURS')).toBe(0);
    expect(exN(h, 'CLOCK_OUT_CANCELLED')).toBe(1); // still there after the day is recalculated
    expect((await h.session(e1, D))!.status).toBe('LATE');
    // the old "No" can no longer be changed (it would bring back the 15:00 clock out)
    const before = outs(h, e1).length;
    expect((await press('y', '15:30')).status).toBe(200);
    expect(h.tg.filter((x) => x.method === 'answerCallbackQuery').at(-1)!.body).toMatchObject({ text: 'You have clocked out again since then — this answer can no longer be changed.', show_alert: true });
    expect(q1(h).answer).toBe('NO');
    expect(outs(h, e1).length).toBe(before);
  });

  it('Forgot clock in = an exception the admin approves by correcting the clock in', async () => {
    const { h, e1 } = await lateDay();
    const q = q1(h);
    await h.press({ data: `hq:${q.id}:f`, messageId: q.tg_message_id, fromId: 5100000001, at: lk(D, '15:01') });
    expect(texts(h).at(-1)).toBe('📝 Noted: forgot clock in. An admin will check and correct your clock-in time.');
    const x = h.db.get<any>("SELECT id, severity, status, employee_id, work_date FROM attendance_exceptions WHERE code = 'FORGOT_CLOCK_IN'");
    expect(x).toMatchObject({ severity: 'MEDIUM', status: 'OPEN', employee_id: e1, work_date: D });
    h.now(lk(D, '16:00'));
    const fix = (await h.req('GET', `/api/exceptions/${x.id}/fix`)).json.fix;
    const ci = h.db.get<any>("SELECT id FROM attendance_events WHERE employee_id = ? AND event_type = 'CLOCK_IN'", e1);
    expect(fix).toMatchObject({ type: 'CLOCK_IN', ts: lk(D, '07:00'), on: true, targetEventId: ci.id, workDate: D });
    expect((await h.req('PUT', `/api/exceptions/${x.id}`, { status: 'RESOLVED', note: 'approved', fix: { employeeId: e1, workDate: D, eventType: 'CLOCK_IN', ts: fix.ts, reason: fix.reason.en, targetEventId: fix.targetEventId } })).status).toBe(200);
    const s = (await h.session(e1, D))!;
    expect(s.actual_in_at).toBe(lk(D, '07:00'));
    expect(s.late_min).toBe(0);
    expect(h.db.get<any>("SELECT COUNT(*) AS n FROM attendance_events WHERE employee_id = ? AND event_type = 'CLOCK_IN' AND is_voided = 0", e1).n).toBe(1);
    expect(exN(h, 'INCOMPLETE_HOURS')).toBe(0);
    // changing the answer away from "Forgot clock in" takes back an exception that is still open (this one is resolved: kept)
    expect(h.db.get<any>("SELECT status FROM attendance_exceptions WHERE code = 'FORGOT_CLOCK_IN'").status).toBe('RESOLVED');
  });

  it('nobody answers within 2 h → "No answer" exception', async () => {
    const { h } = await lateDay();
    await h.cron(lk(D, '16:00'));
    expect(exN(h, 'INCOMPLETE_NO_ANSWER')).toBe(0);
    await h.cron(lk(D, '17:15'));
    expect(exN(h, 'INCOMPLETE_NO_ANSWER')).toBe(1);
  });

  it('OT / ST days and days marked OT by hand are not checked', async () => {
    const { h, e1, e2 } = await fixture();
    // a shift whose code is in "Codes not checked" (ST)
    expect((await h.req('POST', '/api/shifts', { code: 'ST', name: 'ST Day', start: '07:00', end: '15:00' })).status).toBe(200);
    const st = h.db.get<any>("SELECT id FROM shift_templates WHERE code = 'ST'").id;
    expect((await h.req('PUT', '/api/roster/cell', { employeeId: e1, date: D, value: st, reason: 'ST day' })).status).toBe(200);
    // a normal shift marked OT by hand
    await h.roster(e2, D, 'A');
    expect((await h.req('PUT', '/api/roster/ot', { employeeId: e2, date: D, on: true })).status).toBe(200);
    for (const t of [1001, 1002]) { await h.send({ text: 'IN', ts: lk(D, '09:00'), thread: t }); await h.send({ text: 'OUT', ts: lk(D, '13:00'), thread: t }); }
    await h.flush();
    expect(h.db.get<any>('SELECT COUNT(*) AS n FROM hours_questions').n).toBe(0);
    expect(exN(h, 'INCOMPLETE_HOURS')).toBe(0);
    expect(texts(h).slice(-1)).toEqual(['✅ Clock Out recorded · 13:00 (Sri Lanka time)']);
    // the list is per currency: without ST, the ST day is checked (recalculated)
    expect((await h.req('PUT', '/api/settings/rules', { currency: 'LKR', lateAsException: false, botReply: true, noHoursCodes: ['OT'] })).status).toBe(200);
    expect((await h.req('GET', '/api/meta')).json.rulesCur.LKR.noHoursCodes).toEqual(['OT']);
    await h.cron(lk(D, '14:00'));
    expect(h.db.get<any>("SELECT employee_id FROM attendance_exceptions WHERE code = 'INCOMPLETE_HOURS'")).toEqual({ employee_id: e1 });
  });

  it('the texts can be changed and the question switched off (the exception is still listed)', async () => {
    const { h, e1 } = await fixture();
    await h.roster(e1, D, 'A');
    const { DEFAULT_BOT_TEXTS } = await import('../src/shared/codes');
    expect((await h.req('PUT', '/api/settings/bot-texts', { ...DEFAULT_BOT_TEXTS, incomplete: '{name}: until {until}, {short} short ({worked}/{need}, in {in}, out {out}, shift {shift})', incYes: 'OK', incNo: 'Oops', incForgot: 'Forgot IN' })).status).toBe(200);
    await h.send({ text: 'IN', ts: lk(D, '07:30'), thread: 1001 });
    await h.send({ text: 'OUT', ts: lk(D, '14:00'), thread: 1001 });
    await h.flush();
    expect(texts(h).at(-1)).toBe('✅ Clock Out recorded · 14:00 (Sri Lanka time)\n\nNimal Perera: until 15:30, 1h 30m short (6h 30m/8h, in 07:30, out 14:00, shift 07:00–15:00)');
    expect((sent(h).at(-1)!.body.reply_markup as any).inline_keyboard[0].map((b: any) => b.text)).toEqual(['OK', 'Oops', 'Forgot IN']);
    // an older page that does not send the new switch keeps it as it is
    expect((await h.req('PUT', '/api/settings/bot-switches', { early: true, late: true, scheduled: true })).json).toMatchObject({ unchanged: true });
    expect((await h.req('PUT', '/api/settings/bot-switches', { early: true, late: true, scheduled: true, incomplete: false })).status).toBe(200);
    await h.roster(e1, '2026-10-16', 'A');
    await h.send({ text: 'IN', ts: lk('2026-10-16', '07:30'), thread: 1001 });
    await h.send({ text: 'OUT', ts: lk('2026-10-16', '14:00'), thread: 1001 });
    await h.flush();
    expect(texts(h).at(-1)).toBe('✅ Clock Out recorded · 14:00 (Sri Lanka time)');
    expect(h.db.get<any>('SELECT COUNT(*) AS n FROM hours_questions').n).toBe(1);
    expect(exN(h, 'INCOMPLETE_HOURS')).toBe(2);
  });
});

describe('off day clock in: "Is this OT?" with its own buttons', () => {
  const sent = (h: Harness) => h.tg.filter((x) => x.method === 'sendMessage');
  const q1 = (h: Harness) => h.db.get<any>("SELECT * FROM ot_questions WHERE kind = 'EARLY' ORDER BY id DESC LIMIT 1");
  const otDay = async (h: Harness, e: number, d: string) => (await h.req('GET', `/api/attendance?from=${d}&to=${d}&emp=${e}`)).json.rows[0]?.ot_day;
  const rosterOt = async (h: Harness, e: number, d: string) => (await h.req('GET', `/api/roster?from=${d}&to=${d}&size=100`)).json.ot.some((x: any) => x.employee_id === e && x.work_date === d);

  it('OFF day: asked right after the clock in; Yes = OT, No = not OT', async () => {
    const { h, e1, e2 } = await fixture();
    await h.roster(e1, D, 'OFF');
    await h.roster(e2, D, 'OFF');
    await h.send({ text: 'IN', ts: lk(D, '11:09'), thread: 1001 });
    await h.flush();
    const m = sent(h).at(-1)!;
    expect(m.body.text).toBe('📅 Today is your day off (OFF), but you clocked in at 11:09. Is this OT?');
    const q = q1(h);
    expect(m.body.reply_markup).toEqual({ inline_keyboard: [[{ text: 'Yes, OT', callback_data: `ot:${q.id}:y` }, { text: 'No', callback_data: `ot:${q.id}:n` }]] });
    await h.press({ data: `ot:${q.id}:y`, messageId: q.tg_message_id, fromId: 5100000001, name: 'Nimal', at: lk(D, '11:10') });
    expect(sent(h).at(-1)!.body.text).toBe('✅ Recorded as OT on your day off. Clock in 11:09. Thank you!');
    expect(h.tg.filter((x) => x.method === 'editMessageText').at(-1)!.body.text).toBe('📅 Today is your day off (OFF), but you clocked in at 11:09. Is this OT?\n\n✓ Yes, OT · Nimal · 11:10');
    await h.send({ text: 'OUT', ts: lk(D, '15:00'), thread: 1001 });
    expect(await otDay(h, e1, D)).toBe(1);
    expect(await rosterOt(h, e1, D)).toBe(true);
    // e2 answers No: worked, but not OT
    await h.send({ text: 'IN', ts: lk(D, '12:00'), thread: 1002 });
    await h.flush();
    const q2 = q1(h);
    await h.press({ data: `ot:${q2.id}:n`, messageId: q2.tg_message_id, fromId: 5100000001, at: lk(D, '12:01') });
    expect(sent(h).at(-1)!.body.text).toBe('✅ Recorded: not OT. Your clock in is 12:00.');
    // the texts are set on their own (Settings → Bot messages → Off day clock in)
    const { DEFAULT_BOT_TEXTS } = await import('../src/shared/codes');
    expect((await h.req('PUT', '/api/settings/bot-texts', { ...DEFAULT_BOT_TEXTS, offYes: 'OT 是', offNo: '不是 OT' })).status).toBe(200);
    await h.press({ data: `ot:${q2.id}:c`, messageId: q2.tg_message_id, fromId: 5100000001, at: lk(D, '12:02') });
    expect((h.tg.filter((x) => x.method === 'editMessageReplyMarkup').at(-1)!.body.reply_markup as any).inline_keyboard[0].map((b: any) => b.text)).toEqual(['OT 是', '不是 OT']);
    await h.send({ text: 'OUT', ts: lk(D, '15:00'), thread: 1002 });
    expect(await otDay(h, e2, D)).toBe(0);
    expect(await rosterOt(h, e2, D)).toBe(false);
  });

  it('also on leave codes and unscheduled days; not on days already marked OT; not when switched off', async () => {
    const { h, e1, e2 } = await fixture();
    expect((await h.req('POST', '/api/roster-codes', { code: 'VL', name: 'Vacation leave', color: 5 })).status).toBe(200);
    expect((await h.req('POST', '/api/roster-codes', { code: 'OT', name: 'Overtime', color: 1 })).status).toBe(200);
    expect((await h.req('PUT', '/api/roster/cell', { employeeId: e1, date: D, value: 'VL', reason: 'leave' })).status).toBe(200);
    await h.send({ text: 'IN', ts: lk(D, '09:00'), thread: 1001 });
    await h.flush();
    expect(sent(h).at(-1)!.body.text).toBe('📅 Today is your day off (VL), but you clocked in at 09:00. Is this OT?');
    // unscheduled day (nothing on the roster) → asked as OFF
    await h.send({ text: 'IN', ts: lk('2026-10-16', '09:00'), thread: 1001 });
    await h.flush();
    expect(sent(h).at(-1)!.body.text).toBe('📅 Today is your day off (OFF), but you clocked in at 09:00. Is this OT?');
    // roster code OT: already OT, not asked
    expect((await h.req('PUT', '/api/roster/cell', { employeeId: e2, date: D, value: 'OT', reason: 'overtime' })).status).toBe(200);
    const n = sent(h).length;
    await h.send({ text: 'IN', ts: lk(D, '09:30'), thread: 1002 });
    await h.flush();
    expect(sent(h).length).toBe(n + 1); // only the clock-in confirmation
    expect(h.db.get<any>("SELECT COUNT(*) AS n FROM ot_questions WHERE employee_id = ?", e2).n).toBe(0);
    // switched off: not asked (the day still counts as OT once clocked out)
    expect((await h.req('PUT', '/api/settings/bot-switches', { early: true, late: true, scheduled: true, incomplete: true, dayoff: false })).status).toBe(200);
    await h.roster(e2, '2026-10-17', 'OFF');
    await h.send({ text: 'IN', ts: lk('2026-10-17', '10:00'), thread: 1002 });
    await h.send({ text: 'OUT', ts: lk('2026-10-17', '14:00'), thread: 1002 });
    await h.flush();
    expect(h.db.get<any>("SELECT COUNT(*) AS n FROM ot_questions WHERE employee_id = ?", e2).n).toBe(0);
    expect(await otDay(h, e2, '2026-10-17')).toBe(1);
  });

  it('nobody answers → "No answer" exception (day off); the day still counts as OT', async () => {
    const { h, e1 } = await fixture();
    await h.roster(e1, D, 'OFF');
    await h.send({ text: 'IN', ts: lk(D, '09:00'), thread: 1001 });
    await h.send({ text: 'OUT', ts: lk(D, '10:30'), thread: 1001 });
    await h.flush();
    await h.cron(lk(D, '11:30'));
    const x = h.db.get<any>("SELECT detail FROM attendance_exceptions WHERE code = 'OT_NO_ANSWER'");
    expect(JSON.parse(x.detail).en).toContain('clock in on a day off');
    expect(await otDay(h, e1, D)).toBe(1);
  });

  it('a shift day still gets the normal early question', async () => {
    const { h, e1 } = await fixture();
    await h.roster(e1, D, 'A'); // 07:00
    await h.send({ text: 'IN', ts: lk(D, '06:00'), thread: 1001 });
    await h.flush();
    expect(sent(h).at(-1)!.body.text).toBe('⏰ Your shift is 07:00–15:00, but you clocked in early at 06:00. Is this OT?');
  });
});

describe('reports: one employee over a period (popup and HTML export)', () => {
  it('totals, every session day in date order, roster codes and manual OT of the days without one', async () => {
    const { h, e1, e2 } = await fixture(lk('2026-10-14', '05:00')); // topic bindings count from their creation
    const [d1, d2, d3, d4] = ['2026-10-15', '2026-10-16', '2026-10-17', '2026-10-18'];
    await h.roster(e1, d1, 'A'); // 07:00–15:00
    await h.send({ text: 'IN', ts: lk(d1, '07:20'), thread: 1001 }); // 20 min late
    await h.send({ text: 'OUT', ts: lk(d1, '15:05'), thread: 1001 });
    await h.send({ text: 'IN', ts: lk(d2, '09:00'), thread: 1001 }); // a day off worked → that day's OT
    await h.send({ text: 'OUT', ts: lk(d2, '13:00'), thread: 1001 });
    expect((await h.req('PUT', '/api/roster/cell', { employeeId: e1, date: d3, value: 'OFF', reason: 'weekly off' })).status).toBe(200);
    expect((await h.req('PUT', '/api/roster/ot', { employeeId: e1, date: d4, on: true })).status).toBe(200);
    h.now(lk('2026-10-20', '12:00'));
    const r = await h.req('GET', `/api/reports/employee/${e1}?from=${d1}&to=${d4}`);
    expect(r.status).toBe(200);
    expect(r.json.employee).toMatchObject({ employee_code: 'E001' });
    // present counts shift days only (the day off worked is OT, not attendance); OT: worked day off + manual mark
    expect(r.json.summary).toMatchObject({ scheduled: 1, present: 1, late_times: 1, late_min: 20, ot_times: 2 });
    expect(r.json.rows.map((x: any) => [x.work_date, x.shift_name, x.ot_day])).toEqual([[d1, 'A Shift', 0], [d2, null, 1]]);
    expect(r.json.marks).toEqual([{ date: d3, code: 'OFF' }]);
    expect(r.json.otMarks.map((m: any) => m.date)).toEqual([d4]);
    // the HTML export carries the same days, each day's popup data and the days without a session
    const x = (await h.req('GET', `/api/reports/export?from=${d1}&to=${d4}&emp=${e1}`)).json;
    expect(x.days.map((d: any) => d.work_date)).toEqual([d1, d2]);
    expect(x.detail.events.filter((ev: any) => ev.session_id === x.days[0].session_id).map((ev: any) => ev.event_type)).toEqual(['CLOCK_IN', 'CLOCK_OUT']);
    expect(x.marks).toEqual([{ employee_id: e1, date: d3, code: 'OFF' }]);
    expect(x.otMarks).toEqual([{ employee_id: e1, date: d4 }]);
    // another employee's days never leak into the export of one currency / one employee
    expect(x.days.every((d: any) => d.employee_id === e1)).toBe(true);
    expect((await h.req('GET', '/api/reports/employee/99999?from=2026-10-15&to=2026-10-18')).status).toBe(404);
    void e2;
  });

  it('a currency-limited account cannot open another currency\'s employee', async () => {
    const { h, e1 } = await fixture(lk('2026-10-20', '12:00'));
    await h.req('POST', '/api/currencies', { code: 'PKR' });
    expect((await h.req('POST', '/api/admins', { username: 'pkr', password: 'pkr-password-12', role: 'admin', currencies: ['PKR'] })).status).toBe(200);
    await h.login('pkr', 'pkr-password-12');
    expect((await h.req('GET', `/api/reports/employee/${e1}?from=2026-10-15&to=2026-10-18`)).status).toBe(403);
    const x = (await h.req('GET', '/api/reports/export?from=2026-10-01&to=2026-10-20')).json;
    expect(JSON.stringify(x)).not.toContain('E001');
  });
});

describe('manual OT on the roster', () => {
  it('OT is counted in times: every day with the red OT badge counts once (marked by hand, day off worked, bot-confirmed)', async () => {
    const { h, e1, e2 } = await fixture();
    await h.roster(e1, D, 'A'); // 07:00–15:00
    await h.send({ text: 'IN', ts: lk(D, '06:20'), thread: 1001, fromId: 111 }); // early → the bot asks
    const q = h.db.get<any>("SELECT * FROM ot_questions WHERE kind = 'EARLY'");
    await h.press({ data: `ot:${q.id}:y`, messageId: q.tg_message_id, fromId: 111, name: 'Ali', at: lk(D, '06:25') });
    await h.send({ text: 'OUT', ts: lk(D, '15:00'), thread: 1001, fromId: 111 });
    const R = `from=${D}&to=${D}`;
    const att = async (id: number) => (await h.req('GET', `/api/attendance?${R}`)).json.rows.find((r: any) => r.employee_id === id)?.ot_day;
    const rep = async (id: number, r = R) => (await h.req('GET', `/api/reports?${r}`)).json.rows.find((x: any) => x.employee_id === id)?.ot_times;
    expect([await att(e1), await rep(e1)]).toEqual([1, 1]); // bot: Yes
    // marked by hand on the same day: still 1 (no double counting); no duration needed
    expect((await h.req('PUT', '/api/roster/ot', { employeeId: e1, date: D, on: true, note: 'stayed late' })).status).toBe(200);
    expect((await h.req('GET', `/api/roster?${R}`)).json.otManual.map((m: any) => [m.employee_id, m.note])).toEqual([[e1, 'stayed late']]);
    expect([await att(e1), await rep(e1)]).toEqual([1, 1]);
    expect((await h.req('GET', `/api/reports/export?${R}`)).json.rows.find((r: any) => r.employee_id === e1).ot_times).toBe(1);
    expect((await h.req('GET', `/api/attendance/export?${R}`)).json.rows.find((r: any) => r.employee_id === e1).ot_day).toBe(1);
    expect((await h.req('GET', `/api/sessions/${e1}/${D}`)).json.otMark).toMatchObject({ note: 'stayed late' });
    // a day without any punches can be marked too and counts; another marked day → 2 times in the range
    const D2 = '2026-10-14';
    expect((await h.req('PUT', '/api/roster/ot', { employeeId: e1, date: D2, on: true })).status).toBe(200);
    expect(await rep(e1, `from=${D2}&to=${D}`)).toBe(2);
    // worked on a day off (no shift) counts once by itself
    await h.send({ text: 'IN', ts: lk(D, '09:00'), thread: 1002 });
    await h.send({ text: 'OUT', ts: lk(D, '13:00'), thread: 1002 });
    expect([await att(e2), await rep(e2)]).toEqual([1, 1]);
    // an ordinary day is 0
    expect((await h.req('PUT', '/api/roster/ot', { employeeId: e1, date: D2, on: false })).status).toBe(200);
    expect(await rep(e1, `from=${D2}&to=${D2}`)).toBeUndefined(); // no session that day, no mark → not in the summary
    expect(h.db.rows("SELECT action FROM audit_logs WHERE action LIKE 'OT_MARK_%' ORDER BY id").map((r: any) => r.action)).toEqual(['OT_MARK_ADDED', 'OT_MARK_ADDED', 'OT_MARK_REMOVED']);
    // the employee can still be deleted with a mark on file
    const code = h.db.get<any>('SELECT employee_code FROM employees WHERE id = ?', e1).employee_code;
    expect((await h.req('POST', `/api/employees/${e1}/delete`, { confirm: code })).status).toBe(200);
  });

  it('upgrades a table created by the first (display-only) version', async () => {
    const { h } = await fixture();
    h.db.sqlite.exec('DROP TABLE ot_marks; CREATE TABLE ot_marks (employee_id INTEGER NOT NULL, work_date TEXT NOT NULL, note TEXT, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (employee_id, work_date))');
    const { ensureOtMarks, resetOtMarksForTests } = await import('../src/worker/lib/otMarks');
    resetOtMarksForTests();
    await ensureOtMarks(h.env.DB);
    expect(h.db.rows("SELECT name FROM pragma_table_info('ot_marks')").map((r: any) => r.name)).toContain('minutes');
  });
});

describe('roster OT tag', () => {
  it('worked on a day off → OT; a long day is OT only when confirmed through the bot; no clock out → never OT', async () => {
    const { h, e1, e2 } = await fixture();
    await h.roster(e1, D, 'A'); // A = 07:00–15:00
    await h.send({ text: 'IN', ts: lk(D, '05:00'), thread: 1001 });
    await h.send({ text: 'OUT', ts: lk(D, '15:30'), thread: 1001 }); // 10h30m on shift, nobody confirmed OT
    await h.send({ text: 'IN', ts: lk(D, '09:00'), thread: 1002 }); // E002 has no shift: day off
    const ot = async () => (await h.req('GET', `/api/roster?from=${D}&to=${D}`)).json.ot.map((o: any) => [o.employee_id, o.kind]).sort();
    expect(await ot()).toEqual([]); // E002 has not clocked out yet
    await h.send({ text: 'OUT', ts: lk(D, '13:00'), thread: 1002 });
    expect(await ot()).toEqual([[e2, 'OFF']]);
    expect((await h.session(e1, D))!.ot_ms).toBeNull();
  });
});


describe('shift matching window (fixed, no longer a setting)', () => {
  it('is always 4 hours: a saved window is ignored, a punch 3h 50m before the shift still belongs to it', async () => {
    const { h, e1 } = await fixture();
    // an old client sending windowHours is accepted, the value is not stored and not used
    expect((await h.req('PUT', '/api/settings/rules', { currency: 'LKR', windowHours: 1, lateAsException: false, botReply: true })).status).toBe(200);
    expect((await h.req('GET', '/api/meta')).json.rulesCur.LKR.windowHours).toBeUndefined();
    await h.roster(e1, D, 'B'); // 15:00–23:00
    await h.send({ text: 'IN', ts: lk(D, '11:10'), thread: 1001 });
    expect((await h.session(e1, D))!.shift_instance_id).not.toBeNull();
  });
});

describe('one-time rechecks done by the cron (no manual migration step)', () => {
  it('break limit in whole minutes: a day flagged "1h 30m > 90m" under the old rule is cleared once after the deploy', async () => {
    const { h, e1 } = await fixture();
    await h.roster(e1, D, 'A');
    await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1001 });
    await h.send({ text: 'BREAK', ts: lk(D, '10:00'), thread: 1001 });
    await h.send({ text: 'RESUME', ts: lk(D, '11:30') + 20_000, thread: 1001 }); // 1h 30m 20s, shown as 1h 30m
    await h.send({ text: 'OUT', ts: lk(D, '15:00'), thread: 1001 });
    expect((await h.session(e1, D))!.break_exceeded).toBe(0); // new rule
    // what the old rule (compared to the second) had stored before this version was deployed
    h.db.sqlite.exec(`UPDATE attendance_sessions SET break_exceeded = 1, next_check_at = NULL WHERE employee_id = ${e1}`);
    h.db.sqlite.exec(`INSERT INTO attendance_exceptions (dedupe_key, source, code, severity, employee_id, work_date, occurred_at, detail, status, created_at, updated_at)
      VALUES ('C|${e1}|${D}|BREAK_LIMIT_EXCEEDED|', 'COMPUTED', 'BREAK_LIMIT_EXCEEDED', 'LOW', ${e1}, '${D}', 0, '{"zh":"x","en":"daily total 1h 30m > 90m"}', 'OPEN', 0, 0)`);
    const open = () => h.db.rows<any>("SELECT id FROM attendance_exceptions WHERE code = 'BREAK_LIMIT_EXCEEDED' AND status = 'OPEN'").length;
    expect(open()).toBe(1);
    await h.cron(lk(D, '16:00'));
    expect(open()).toBe(0);
    expect((await h.session(e1, D))!.break_exceeded).toBe(0);
    expect(h.db.get<any>("SELECT value FROM system_settings WHERE key = 'recheck_break_whole_minutes'")).toMatchObject({ value: '1' });
    // it runs once only: the next cron run does not mark the days again
    h.db.sqlite.exec(`UPDATE attendance_sessions SET break_exceeded = 1, next_check_at = NULL WHERE employee_id = ${e1}`);
    const { oneTimeRechecks } = await import('../src/worker/cron');
    expect(await oneTimeRechecks(h.env.DB, lk(D, '16:15'))).toEqual([]);
    expect((await h.session(e1, D))!.next_check_at).toBeNull();
  });
});

describe('daily break allowance (Attendance rules)', () => {
  it('one setting for every shift; empty = no limit', async () => {
    const { h, e1 } = await fixture();
    await h.roster(e1, D, 'A');
    await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1001 });
    await h.send({ text: 'BREAK', ts: lk(D, '10:00'), thread: 1001 });
    await h.send({ text: 'RESUME', ts: lk(D, '11:00'), thread: 1001 }); // 60 min
    const ex = async () => (await h.session(e1, D))!.break_exceeded;
    expect(await ex()).toBe(0); // default 90 min
    await h.req('PUT', '/api/settings/rules', { windowHours: 4, lateAsException: false, botReply: true, breakMinutes: 30 });
    await h.cron(lk(D, '12:00'));
    expect(await ex()).toBe(1);
    await h.req('PUT', '/api/settings/rules', { windowHours: 4, lateAsException: false, botReply: true, breakMinutes: null });
    await h.cron(lk(D, '12:00'));
    expect(await ex()).toBeNull();
  });
});

describe('rules and roster per currency', () => {
  it('each currency has its own rules; saving one currency does not touch another', async () => {
    const { h, e1 } = await fixture();
    await h.req('POST', '/api/currencies', { code: 'PHP' });
    await h.roster(e1, D, 'A');
    await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1001 });
    await h.send({ text: 'BREAK', ts: lk(D, '10:00'), thread: 1001 });
    await h.send({ text: 'RESUME', ts: lk(D, '11:00'), thread: 1001 }); // 60 min
    const ex = async () => (await h.session(e1, D))!.break_exceeded;
    const base = { windowHours: 4, lateAsException: false, botReply: true };
    expect((await h.req('PUT', '/api/settings/rules', { ...base, currency: 'PHP', breakMinutes: 30 })).status).toBe(200);
    await h.cron(lk(D, '12:00'));
    expect(await ex()).toBe(0); // LKR still 90 min
    await h.req('PUT', '/api/settings/rules', { ...base, currency: 'LKR', breakMinutes: 45, otHours: 10 });
    await h.cron(lk(D, '12:01'));
    expect(await ex()).toBe(1);
    const m = (await h.req('GET', '/api/meta')).json;
    expect(m.rulesCur.PHP).toMatchObject({ breakMinutes: 30 });
    expect(m.rulesCur.LKR).toMatchObject({ breakMinutes: 45, otHours: 10 });
    expect((await h.req('PUT', '/api/settings/rules', { ...base, currency: 'XXX' })).status).toBe(404);
  });

  it('roster counts, import into one currency skips other currencies, history follows the currency', async () => {
    const { h, e1 } = await fixture();
    await h.req('POST', '/api/currencies', { code: 'PHP' });
    await h.employee('P001', 'Maria', null, 'PHP');
    const r = await h.req('GET', `/api/roster?from=${D}&to=${D}&cur=PHP`);
    expect(r.json.counts).toMatchObject({ LKR: 2, PHP: 1 });
    expect(r.json.employees.map((e: any) => e.employee_code)).toEqual(['P001']);
    const grid = [['PSD ID', '2026-10-21'], ['E001', 'A'], ['P001', 'B']];
    const plan = (await h.req('POST', '/api/roster/import', { grid, fileName: 'lkr.csv', currency: 'LKR' })).json.plan;
    expect(plan).toMatchObject({ changeCount: 1, skipped: 1 });
    await h.req('POST', '/api/roster/import', { grid, fileName: 'lkr.csv', currency: 'LKR', apply: true, reason: 'LKR week' });
    expect(h.db.get<any>("SELECT COUNT(*) AS n FROM shift_instances WHERE shift_date = '2026-10-21'").n).toBe(1);
    await h.roster(e1, '2026-10-22', 'A');
    const lkr = (await h.req('GET', '/api/roster/history-log?cur=LKR')).json;
    const php = (await h.req('GET', '/api/roster/history-log?cur=PHP')).json;
    expect(lkr.total).toBe(2); // the LKR import + E001's change
    expect(php.total).toBe(0);
  });
});

describe('employee import / export', () => {
  it('exports, then imports new employees, updates and topic moves; bad rows are skipped', async () => {
    const { h } = await fixture();
    await h.req('POST', '/api/currencies', { code: 'PHP' });
    const ex = (await h.req('GET', '/api/export/employees?status=ACTIVE')).json.rows;
    expect(ex.map((r: any) => [r.employee_code, r.message_thread_id])).toEqual([['E001', 1001], ['E002', 1002]]);
    const grid = [
      ['PSD ID', 'Employee Name', 'Currency', 'Chat ID', 'Thread ID', 'Status'],
      ['E001', 'Nimal P.', '', '', '', 'ACTIVE'],                 // rename only; topic kept
      ['E002', 'Kasun Silva', 'PHP', String(CHAT), '1001', ''],   // takes E001's topic → E001 still holds it → error
      ['N100', 'New Person', 'PHP', String(CHAT).replace('-100', ''), '#2001', ''], // link form chat id
      ['N101', 'No Currency', '', '', '', ''],
      ['bad id', 'X', 'PHP', '', '', ''],
    ];
    const plan = (await h.req('POST', '/api/employees/import', { grid, fileName: 'emp.xlsx' })).json.plan;
    expect(plan).toMatchObject({ newCount: 1, updateCount: 1, unchanged: 0, errorCount: 3 });
    const r = await h.req('POST', '/api/employees/import', { grid, fileName: 'emp.xlsx', apply: true });
    expect(r.json.applied).toEqual({ added: 1, updated: 1 });
    const e1 = h.db.get<any>("SELECT e.name, m.message_thread_id AS t FROM employees e JOIN telegram_topic_mappings m ON m.employee_id = e.id AND m.is_active = 1 WHERE e.employee_code = 'E001'");
    expect(e1).toMatchObject({ name: 'Nimal P.', t: 1001 });
    const n = h.db.get<any>("SELECT e.currency_code, m.chat_id, m.message_thread_id AS t FROM employees e JOIN telegram_topic_mappings m ON m.employee_id = e.id AND m.is_active = 1 WHERE e.employee_code = 'N100'");
    expect(n).toMatchObject({ currency_code: 'PHP', chat_id: CHAT, t: 2001 });
    // swap topics inside one file
    const swap = [['PSD ID', 'Employee Name', 'Chat ID', 'Thread ID'], ['E001', 'Nimal P.', String(CHAT), '1002'], ['E002', 'Kasun Silva', String(CHAT), '1001']];
    expect((await h.req('POST', '/api/employees/import', { grid: swap, apply: true })).json.applied).toEqual({ added: 0, updated: 2 });
    const t = (c: string) => h.db.get<any>(`SELECT m.message_thread_id AS t FROM employees e JOIN telegram_topic_mappings m ON m.employee_id = e.id AND m.is_active = 1 WHERE e.employee_code = '${c}'`).t;
    expect([t('E001'), t('E002')]).toEqual([1002, 1001]);
  });
});

describe('disable / active / delete employee', () => {
  it('active brings the employee and their old topic back', async () => {
    const { h, e1 } = await fixture();
    await h.req('POST', `/api/employees/${e1}/deactivate`, { reason: 'Leave' });
    const r = await h.req('POST', `/api/employees/${e1}/activate`, {});
    expect(r.json).toMatchObject({ ok: true, topic: 1001 });
    expect(h.db.get<any>('SELECT employment_status FROM employees WHERE id = ?', e1).employment_status).toBe('ACTIVE');
    expect((await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1001 })).status).toBe(200);
    expect(h.db.get<any>('SELECT COUNT(*) AS n FROM attendance_events WHERE employee_id = ?', e1).n).toBe(1);
    expect((await h.req('POST', `/api/employees/${e1}/activate`, {})).status).toBe(409);
  });

  it('delete removes the employee and all their data, keeps only the audit log; other employees untouched', async () => {
    const { h, e1, e2 } = await fixture();
    await h.roster(e1, D, 'A');
    await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1001 });
    await h.send({ text: 'OUT', ts: lk(D, '15:00'), thread: 1001 });
    await h.send({ text: 'hello clock', ts: lk(D, '15:01'), thread: 1001 });
    await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1002 });
    const evId = h.db.get<any>("SELECT id FROM attendance_events WHERE employee_id = ? AND event_type = 'CLOCK_OUT'", e1).id;
    await h.req('POST', `/api/sessions/${e1}/${D}/adjustments`, { action: 'VOID_EVENT', targetEventId: evId, reason: 'Sent OUT by mistake' });
    expect((await h.req('POST', `/api/employees/${e1}/delete`, { confirm: 'E002' })).status).toBe(400);
    expect((await h.req('POST', `/api/employees/${e1}/delete`, { confirm: 'E001' })).status).toBe(200);
    const cnt = (sql: string, ...p: unknown[]) => h.db.get<any>(sql, ...p).n;
    for (const tbl of ['attendance_events', 'attendance_adjustments', 'attendance_sessions', 'shift_instances', 'telegram_topic_mappings', 'attendance_exceptions', 'telegram_messages'])
      expect(cnt(`SELECT COUNT(*) AS n FROM ${tbl} WHERE employee_id = ?`, e1)).toBe(0);
    expect(cnt('SELECT COUNT(*) AS n FROM telegram_messages WHERE message_thread_id = 1001')).toBe(0);
    expect(cnt('SELECT COUNT(*) AS n FROM employees WHERE id = ?', e1)).toBe(0);
    expect(cnt('SELECT COUNT(*) AS n FROM attendance_events WHERE employee_id = ?', e2)).toBe(1);
    expect(cnt("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'EMPLOYEE_DELETED' AND entity_id = 'E001'")).toBe(1);
    expect(cnt("SELECT COUNT(*) AS n FROM system_settings WHERE key = 'purge_employee'")).toBe(0);
    // raw data of other employees is still append-only
    expect(() => h.db.x('DELETE FROM attendance_events WHERE employee_id = ?', e2)).toThrow();
  });
});

describe('roster codes', () => {
  it('admin-defined codes: add, use on the roster and in imports, rename, delete only when unused', async () => {
    const { h, e1 } = await fixture();
    expect((await h.req('GET', '/api/meta')).json.rosterCodes).toEqual([{ code: 'OFF', name: 'Day off', color: 0 }]);
    expect((await h.req('POST', '/api/roster-codes', { code: 'vl', name: 'Vacation Leave', color: 6 })).status).toBe(200);
    expect((await h.req('POST', '/api/roster-codes', { code: 'VL', name: 'Dup', color: 1 })).status).toBe(409);
    expect((await h.req('POST', '/api/roster-codes', { code: 'A', name: 'Clash with shift A', color: 1 })).status).toBe(400);
    // a shift day becomes a leave day: the shift is cancelled and the code is stored
    await h.roster(e1, D2, 'A');
    expect((await h.req('PUT', '/api/roster/cell', { employeeId: e1, date: D2, value: 'VL', reason: 'Annual leave' })).status).toBe(200);
    expect(h.db.get<any>("SELECT adjustment_status FROM shift_instances WHERE employee_id = ? AND shift_date = ?", e1, D2).adjustment_status).toBe('CANCELLED');
    expect(h.db.get<any>('SELECT code FROM roster_marks WHERE employee_id = ? AND mark_date = ?', e1, D2).code).toBe('VL');
    expect((await h.req('PUT', '/api/roster/cell', { employeeId: e1, date: D2, value: 'XX', reason: 'Unknown code' })).status).toBe(400);
    // import: codes, "-" clears, unknown code is an error
    const grid = [['PSD ID', '2026-10-25', '2026-10-26', D2], ['E001', 'VL', 'ZZ', '-']];
    const plan = (await h.req('POST', '/api/roster/import', { grid, fileName: 'r.csv' })).json.plan;
    expect(plan).toMatchObject({ changeCount: 2, errorCount: 1 });
    await h.req('POST', '/api/roster/import', { grid, fileName: 'r.csv', apply: true, reason: 'Leave plan' });
    expect(h.db.rows<any>('SELECT mark_date, code FROM roster_marks WHERE employee_id = ? ORDER BY mark_date', e1)).toEqual([{ mark_date: '2026-10-25', code: 'VL' }]);
    // rename follows onto the roster; delete is refused while used
    expect((await h.req('PUT', '/api/roster-codes/VL', { code: 'AL', name: 'Annual Leave', color: 6 })).status).toBe(200);
    expect(h.db.get<any>('SELECT code FROM roster_marks WHERE employee_id = ?', e1).code).toBe('AL');
    expect((await h.req('DELETE', '/api/roster-codes/AL')).status).toBe(409);
    await h.req('PUT', '/api/roster/cell', { employeeId: e1, date: '2026-10-25', value: '', reason: 'Leave cancelled' });
    expect((await h.req('DELETE', '/api/roster-codes/AL')).status).toBe(200);
    expect((await h.req('DELETE', '/api/roster-codes/OFF')).status).toBe(200); // OFF is not fixed
    expect((await h.req('GET', '/api/meta')).json.rosterCodes).toEqual([]);
  });
});

describe('telegram history import', () => {
  it('reads a Telegram Desktop export: topics via reply chains, punches at Telegram time, skips what the bot already has', async () => {
    const { h, e1, e2 } = await fixture();
    await h.roster(e1, D, 'A'); // 07:00–15:00
    // the bot already received one message (id 9005)
    await h.send({ text: 'OUT', ts: lk(D, '15:02'), thread: 1001, messageId: 9005 });
    const t = (hhmm: string) => String(lk(D, hhmm) / 1000);
    const exp = { name: 'Team', type: 'private_supergroup', id: Number(String(CHAT).replace('-100', '')), messages: [
      { id: 9001, type: 'message', date_unixtime: t('06:58'), reply_to_message_id: 1001, text: [{ type: 'bold', text: 'Clocked In !' }, '\n', { type: 'bold', text: 'Agent: Nimal' }] },
      { id: 9002, type: 'message', date_unixtime: t('10:00'), reply_to_message_id: 1001, text: 'short break' },
      { id: 9003, type: 'message', date_unixtime: t('10:15'), reply_to_message_id: 9002, text: 'RESUME' }, // reply inside the topic
      { id: 9004, type: 'message', date_unixtime: t('11:00'), reply_to_message_id: 1002, text: 'RESUME 10:25' }, // typed time → unclear
      { id: 9005, type: 'message', date_unixtime: t('15:02'), reply_to_message_id: 1001, text: 'OUT' },
      { id: 9006, type: 'message', date_unixtime: t('12:00'), reply_to_message_id: 5555, text: 'IN' }, // topic nobody is bound to
      { id: 9007, type: 'message', date_unixtime: t('12:01'), reply_to_message_id: 1002, text: 'good morning team' },
      { id: 9008, type: 'service', date_unixtime: t('12:02'), action: 'pin_message' },
    ] };
    const { readTelegramExport } = await import('../src/shared/tgexport');
    const x = readTelegramExport(exp);
    expect(x.chatId).toBe(CHAT);
    const body = { chatId: x.chatId, fileName: 'result.json', messages: x.messages };
    const plan = (await h.req('POST', '/api/telegram-import', body)).json.plan;
    expect(plan).toMatchObject({ toAdd: 3, already: 1, unclear: 1, noTopic: 1, notPunch: 1 });
    expect((await h.req('POST', '/api/telegram-import', { ...body, apply: true, reason: '' })).status).toBe(400);
    const r = await h.req('POST', '/api/telegram-import', { ...body, apply: true, reason: 'Before the bot joined' });
    expect(r.json.applied.added).toBe(3);
    const s = (await h.session(e1, D))!;
    expect(s.actual_in_at).toBe(lk(D, '06:58'));
    expect(s.actual_out_at).toBe(lk(D, '15:02'));
    expect(s.break_count).toBe(1);
    expect(h.db.get<any>("SELECT COUNT(*) AS n FROM telegram_messages WHERE source = 'IMPORT'").n).toBe(3);
    expect(h.db.get<any>("SELECT COUNT(*) AS n FROM attendance_exceptions WHERE code = 'DELAYED_DELIVERY'").n).toBe(0); // imported ≠ delivered late
    // importing the same file again adds nothing
    expect((await h.req('POST', '/api/telegram-import', body)).json.plan).toMatchObject({ toAdd: 0, already: 4 });
    expect(h.db.get<any>('SELECT COUNT(*) AS n FROM attendance_events WHERE employee_id = ?', e2).n).toBe(0);
  });
});

describe('employee order follows the uploaded file', () => {
  it('roster and employee imports keep the file row order; new employees go last', async () => {
    const { h } = await fixture();
    await h.employee('E003', 'Aaron', 1003);
    const order = async () => (await h.req('GET', `/api/roster?from=${D}&to=${D}`)).json.employees.map((e: any) => e.employee_code);
    await h.req('POST', '/api/roster/import', { grid: [['PSD ID', D], ['E003', 'A'], ['E001', 'B'], ['E002', 'C']], fileName: 'r.xlsx', apply: true, reason: 'October roster' });
    expect(await order()).toEqual(['E003', 'E001', 'E002']);
    await h.req('POST', '/api/employees/import', { grid: [['PSD ID', 'Employee Name'], ['E002', 'Kasun Silva'], ['E003', 'Aaron'], ['E001', 'Nimal Perera']], apply: true });
    expect((await h.req('GET', '/api/employees?status=ACTIVE')).json.rows.map((e: any) => e.employee_code)).toEqual(['E002', 'E003', 'E001']);
    await h.employee('A000', 'Zed', 1004);
    expect(await order()).toEqual(['E002', 'E003', 'E001', 'A000']);
  });
});

describe('roster history', () => {
  it('lists manual shift changes and one row per roster import, with who, when and why', async () => {
    const { h, e1 } = await fixture();
    await h.roster(e1, '2026-10-20', 'A', 'Cover for sick colleague');
    await h.req('POST', '/api/roster/import', { grid: [['PSD ID', '2026-10-21'], ['E002', 'C']], fileName: 'r.csv', apply: true, reason: 'Weekly roster' });
    const r = await h.req('GET', '/api/roster/history-log');
    expect(r.json.total).toBe(2); // the import's per-cell entry is not listed separately
    const [imp, man] = r.json.rows;
    expect(imp).toMatchObject({ action: 'ROSTER_IMPORTED', entity_id: 'r.csv', actor: 'owner', note: 'Weekly roster' });
    expect(JSON.parse(imp.after_json)).toMatchObject({ added: 1 });
    expect(man).toMatchObject({ action: 'SHIFT_INSTANCE_ADJUSTED', employee_code: 'E001', note: 'Cover for sick colleague', entity_id: 'E001@2026-10-20' });
    expect((await h.req('GET', '/api/roster/history-log?q=nimal')).json.total).toBe(1);
    // custom date range = the day the change was made (Sri Lanka time); a reversed range is accepted
    expect((await h.req('GET', '/api/roster/history-log?from=2026-10-15&to=2026-10-15')).json.total).toBe(2);
    expect((await h.req('GET', '/api/roster/history-log?from=2026-10-16&to=2026-10-31')).json.total).toBe(0);
    expect((await h.req('GET', '/api/roster/history-log?from=2026-10-15&to=2026-10-01')).json.total).toBe(2);
  });
});

describe('currency access (owner / limited admin)', () => {
  async function scoped() {
    const { h, e1, e2 } = await fixture();
    await h.req('POST', '/api/currencies', { code: 'PKR' });
    const p1 = await h.employee('P001', 'Ahad Ali', 2001, 'PKR');
    await h.roster(p1, '2026-10-15', 'B');
    await h.roster(e1, '2026-10-15', 'B');
    expect((await h.req('POST', '/api/admins', { username: 'pkr', password: 'pkr-password-12', role: 'admin', currencies: ['PKR'] })).status).toBe(200);
    await h.login('pkr', 'pkr-password-12');
    return { h, e1, e2, p1 };
  }

  it('a PKR-only account sees and changes only PKR data on every page', async () => {
    const { h, e1, p1 } = await scoped();
    const me = (await h.req('GET', '/api/auth/me')).json;
    expect(me).toMatchObject({ currencies: ['PKR'], owner: false });
    const meta = (await h.req('GET', '/api/meta')).json;
    expect(meta.currencies.map((c: any) => c.code)).toEqual(['PKR']);
    expect(meta.employees.map((e: any) => e.code)).toEqual(['P001']);
    expect(Object.keys(meta.rulesCur)).toEqual(['PKR']);
    const R = 'from=2026-10-01&to=2026-10-31';
    expect((await h.req('GET', `/api/employees`)).json.rows.map((r: any) => r.employee_code)).toEqual(['P001']);
    expect((await h.req('GET', `/api/roster?${R}`)).json.employees.map((r: any) => r.employee_code)).toEqual(['P001']);
    expect((await h.req('GET', `/api/roster?${R}`)).json.counts).toEqual({ PKR: 1 });
    expect((await h.req('GET', `/api/roster/export?${R}`)).json.employees.length).toBe(1);
    for (const path of ['/api/attendance', '/api/reports', '/api/breaks', '/api/attendance/export']) {
      const r = await h.req('GET', `${path}?${R}`);
      expect(r.status, path).toBe(200);
      expect(JSON.stringify(r.json), path).not.toContain('E001');
    }
    // asking for another currency, or another currency's employee, is refused
    expect((await h.req('GET', `/api/attendance?${R}&cur=LKR`)).status).toBe(403);
    expect((await h.req('GET', `/api/roster?${R}&cur=LKR`)).status).toBe(403);
    expect((await h.req('GET', `/api/employees/${e1}`)).status).toBe(403);
    expect((await h.req('GET', `/api/sessions/${e1}/2026-10-15`)).status).toBe(403);
    expect((await h.req('PUT', '/api/roster/cell', { employeeId: e1, date: '2026-10-16', value: 'OFF', reason: 'not mine' })).status).toBe(403);
    expect((await h.req('POST', `/api/employees/${e1}/deactivate`, { reason: 'not mine at all' })).status).toBe(403);
    expect((await h.req('POST', '/api/employees', { code: 'L009', name: 'X', currency: 'LKR', timezone: 'Asia/Colombo', chatId: String(CHAT), threadId: '' })).status).toBe(403);
    // own currency works
    expect((await h.req('PUT', '/api/roster/cell', { employeeId: p1, date: '2026-10-16', value: 'OFF', reason: 'day off' })).status).toBe(200);
    expect((await h.req('GET', `/api/sessions/${p1}/2026-10-15`)).status).toBe(200);
    // settings: only its own currency's attendance rules
    expect((await h.req('PUT', '/api/settings/rules', { lateAsException: true, botReply: false, windowHours: 6, currency: 'PKR' })).status).toBe(200);
    expect((await h.req('PUT', '/api/settings/rules', { lateAsException: true, botReply: false, windowHours: 6, currency: 'LKR' })).status).toBe(403);
    expect((await h.req('PUT', '/api/settings/rules', { lateAsException: true, botReply: false, windowHours: 6 })).status).toBe(403);
    expect((await h.req('PUT', '/api/settings/keywords', TEST_KEYWORDS)).status).toBe(403);
    expect((await h.req('GET', '/api/bots')).status).toBe(403);
    expect((await h.req('GET', '/api/admins')).status).toBe(403);
    expect((await h.req('POST', '/api/currencies', { code: 'INR' })).status).toBe(403);
    // roster import: rows of other currencies are skipped
    const imp = (await h.req('POST', '/api/roster/import', { grid: [['PSD ID', '2026-10-20'], ['E001', 'B'], ['P001', 'B']] })).json.plan;
    expect(imp.changeCount).toBe(1);
    expect(imp.changes[0].code).toBe('P001');
  });

  it('a limited account sees only the audit lines and messages of its currency', async () => {
    const { h, e1 } = await scoped();
    await h.send({ text: 'IN', ts: lk('2026-10-15', '09:00'), thread: 1001 });
    await h.send({ text: 'IN', ts: lk('2026-10-15', '09:01'), thread: 2001 });
    const audit = (await h.req('GET', '/api/audit?size=100')).json;
    const ids = audit.rows.map((r: any) => String(r.entity_id));
    expect(ids).toContain('P001@2026-10-15');
    expect(ids).toContain('P001');
    expect(ids.some((x: string) => x.startsWith('E00'))).toBe(false);
    expect(ids).not.toContain('LKR');
    expect(audit.total).toBe(audit.rows.length);
    const msgs = (await h.req('GET', '/api/messages')).json;
    expect(msgs.rows.map((m: any) => m.message_thread_id)).toEqual([2001]);
    expect(JSON.stringify((await h.req('GET', '/api/exceptions?size=100')).json)).not.toContain('E001');
    await h.login();
    expect((await h.req('GET', '/api/audit?size=100')).json.rows.some((r: any) => String(r.entity_id).startsWith('E001'))).toBe(true);
    expect((await h.req('GET', `/api/employees/${e1}`)).status).toBe(200);
  });

  it('the owner cannot be limited or disabled; only the owner manages accounts', async () => {
    const { h } = await scoped();
    await h.login();
    const list = (await h.req('GET', '/api/admins')).json.rows;
    const owner = list.find((r: any) => r.username === 'owner');
    expect(owner.is_owner).toBe(1);
    expect(list.find((r: any) => r.username === 'pkr').currencies).toEqual(['PKR']);
    expect((await h.req('PUT', `/api/admins/${owner.id}`, { role: 'admin', isActive: true, currencies: ['PKR'] })).status).toBe(400);
    const pkr = list.find((r: any) => r.username === 'pkr');
    // widening access signs the account out so the new access applies at once
    expect((await h.req('PUT', `/api/admins/${pkr.id}`, { role: 'admin', isActive: true, currencies: null })).status).toBe(200);
    await h.login('pkr', 'pkr-password-12');
    expect((await h.req('GET', '/api/meta')).json.currencies.length).toBeGreaterThan(1);
    expect((await h.req('GET', '/api/bots')).status).toBe(403); // all currencies, but still not the owner
  });
});

describe('roster code OT (overtime on a day off)', () => {
  it('punches on an OT day are not an unscheduled punch, and the roster shows OT once clocked out', async () => {
    const { h, e1, e2 } = await fixture();
    await h.req('POST', '/api/roster-codes', { code: 'OT', name: 'Overtime', color: 3 });
    await h.req('PUT', '/api/roster/cell', { employeeId: e1, date: D, value: 'OT', reason: 'overtime day' });
    await h.send({ text: 'IN', ts: lk(D, '09:00'), thread: 1001 });
    await h.send({ text: 'OUT', ts: lk(D, '17:00'), thread: 1001 });
    await h.send({ text: 'IN', ts: lk(D, '09:00'), thread: 1002 }); // E002: nothing on the roster
    await h.send({ text: 'OUT', ts: lk(D, '17:00'), thread: 1002 });
    const codes = (id: number) => h.db.rows<{ code: string }>("SELECT code FROM attendance_exceptions WHERE employee_id = ? AND status = 'OPEN'", id).map((x) => x.code);
    expect(codes(e1)).not.toContain('UNSCHEDULED_PUNCH');
    expect(codes(e2)).toContain('UNSCHEDULED_PUNCH');
    const ot = (await h.req('GET', `/api/roster?from=${D}&to=${D}`)).json.ot.map((o: any) => o.employee_id).sort();
    expect(ot).toEqual([e1, e2].sort());
  });
});

describe('overview card filters', () => {
  it('ANY_LATE / ANY_EARLY / HAS_SHIFT list the people behind the overview numbers', async () => {
    const { h, e1, e2 } = await fixture();
    await h.roster(e1, D, 'A'); // 07:00–15:00
    await h.send({ text: 'IN', ts: lk(D, '07:20'), thread: 1001 }); // late, still working
    await h.send({ text: 'IN', ts: lk(D, '09:00'), thread: 1002 }); // no shift
    h.now(lk(D, '10:00'));
    const ids = async (st: string) => (await h.req('GET', `/api/attendance?from=${D}&to=${D}&status=${st}`)).json.rows.map((r: any) => r.employee_id);
    expect((await h.req('GET', `/api/overview?date=${D}`)).json.late).toBe(1);
    expect(await ids('ANY_LATE')).toEqual([e1]);
    expect(await ids('LATE')).toEqual([]); // status is WORKING while still on shift
    expect(await ids('HAS_SHIFT')).toEqual([e1]);
    expect(await ids('ANY_EARLY')).toEqual([]);
    expect((await ids('')).sort()).toEqual([e1, e2].sort());
  });
});

describe('telegram history import — group without topics', () => {
  it('matches each Telegram account by the Agent name, an account already known, or the admin choice (remembered)', async () => {
    const { h, e2 } = await fixture();
    const ak = await h.employee('E003', 'Ali Khan', null);
    const ar = await h.employee('E004', 'Ali Raza', null);
    await h.send({ text: 'IN', ts: lk(D, '05:30'), thread: 1002, fromId: 333 }); // Kasun's account, seen by the bot in his topic
    await h.req('PUT', '/api/settings/keywords', { keywords: { ...TEST_KEYWORDS, CLOCK_OUT: [...TEST_KEYWORDS.CLOCK_OUT, 'END OF SHIFT'] } });
    const OTHER = -1009998887776;
    const t = (hhmm: string) => String(lk(D, hhmm) / 1000);
    const msg = (id: number, hhmm: string, uid: number, from: string, text: string) => ({ id, type: 'message', date_unixtime: t(hhmm), from, from_id: `user${uid}`, text });
    const exp = { name: 'Old PKR group', type: 'private_supergroup', id: Number(String(OTHER).replace('-100', '')), messages: [
      msg(1, '07:00', 111, 'Ali K.', 'Start of Shift Agent :Ali Khan date: 15/10/2026'),
      msg(2, '10:00', 111, 'Ali K.', 'short break'),
      msg(3, '10:20', 111, 'Ali K.', 'back'),
      msg(4, '15:01', 111, 'Ali K.', 'End of Shift Agent :Ali Khan date: 15/10/2026'),
      msg(5, '07:02', 222, 'Ali', 'Start of Shift Agent :Ali date: 15/10/2026'),
      msg(6, '07:03', 333, 'Kasun', 'IN'),
      msg(7, '07:04', 444, 'YR', 'IN'),
      msg(8, '08:00', 444, 'YR', 'good morning'),
    ] };
    const { readTelegramExport, agentName } = await import('../src/shared/tgexport');
    expect(agentName('Start of Shift Agent :Ali Khan date: 15/10/2026')).toBe('Ali Khan');
    expect(agentName('Agent Name: Hasnain')).toBe('Hasnain');
    expect(agentName('back')).toBeNull();
    const x = readTelegramExport(exp);
    expect(x.messages[0]).toMatchObject({ from: 'Ali K.', fromId: 111 });
    const body = { chatId: x.chatId, fileName: 'result.json', messages: x.messages, topicsSince: x.topicsSince };
    let plan = (await h.req('POST', '/api/telegram-import', body)).json.plan;
    const by = (p: any) => Object.fromEntries(p.senders.map((s: any) => [s.key, [s.by, s.employeeId]]));
    expect(by(plan)).toEqual({ 'u:111': ['NAME', ak], 'u:222': ['TWO', null], 'u:333': ['KNOWN', e2], 'u:444': ['NONE', null] });
    expect(plan.senders.find((s: any) => s.key === 'u:222').cands.map((c: any) => c.id).sort()).toEqual([ak, ar].sort());
    expect(plan).toMatchObject({ toAdd: 5, need: 2 });
    // the admin chooses Ali Raza for account 222; account 444 is left out
    plan = (await h.req('POST', '/api/telegram-import', { ...body, senders: { 'u:222': ar } })).json.plan;
    expect(plan).toMatchObject({ toAdd: 6, need: 1 });
    const r = await h.req('POST', '/api/telegram-import', { ...body, senders: { 'u:222': ar }, apply: true, reason: 'Old group without topics' });
    expect(r.json.applied.added).toBe(6);
    expect((await h.session(ak, D))).toMatchObject({ actual_in_at: lk(D, '07:00'), actual_out_at: lk(D, '15:01'), break_count: 1 });
    expect((await h.session(ar, D))!.actual_in_at).toBe(lk(D, '07:02'));
    expect(h.db.get('SELECT employee_id FROM tg_sender_employees WHERE from_user_id = 222')).toEqual({ employee_id: ar });
    // next time the choice is remembered
    const again = (await h.req('POST', '/api/telegram-import', body)).json.plan;
    expect(by(again)['u:222']).toEqual(['SAVED', ar]);
    expect(again.toAdd).toBe(0);
  });

  it('in a group with topics, only messages from before the first topic are matched by sender', async () => {
    const { h, e2 } = await fixture();
    await h.send({ text: 'IN', ts: lk(D, '05:30'), thread: 1002, fromId: 333 });
    const t = (hhmm: string) => String(lk(D, hhmm) / 1000);
    const exp = { name: 'Team', type: 'private_supergroup', id: Number(String(CHAT).replace('-100', '')), messages: [
      { id: 7001, type: 'message', date_unixtime: t('07:00'), from: 'Kasun', from_id: 'user333', text: 'IN' },
      { id: 7002, type: 'service', date_unixtime: t('09:00'), action: 'topic_created', title: 'Kasun' },
      { id: 7003, type: 'message', date_unixtime: t('15:00'), from: 'Kasun', from_id: 'user333', text: 'OUT' }, // General chat after topics exist
    ] };
    const { readTelegramExport } = await import('../src/shared/tgexport');
    const x = readTelegramExport(exp);
    expect(x.topicsSince).toBe(lk(D, '09:00'));
    const plan = (await h.req('POST', '/api/telegram-import', { chatId: x.chatId, fileName: 'r.json', messages: x.messages, topicsSince: x.topicsSince })).json.plan;
    expect(plan).toMatchObject({ toAdd: 1, noTopic: 1 });
    expect(plan.rows.find((r: any) => r.id === 7001)).toMatchObject({ result: 'NEW', employeeId: e2 });
  });
});

describe('OT questions with buttons', () => {
  const qOf = (h: Harness, kind: string) => h.db.get<any>('SELECT * FROM ot_questions WHERE kind = ?', kind);
  const sent = (h: Harness, starts: string) => h.tg.filter((x) => x.method === 'sendMessage' && String(x.body.text).startsWith(starts));

  it('early clock in: the bot asks right away; Yes counts OT from the clock in, the answer can be changed, anyone may answer', async () => {
    const { h, e1 } = await fixture();
    await h.roster(e1, D, 'A'); // 07:00–15:00
    await h.send({ text: 'IN', ts: lk(D, '06:20'), thread: 1001, fromId: 111 });
    const q = qOf(h, 'EARLY');
    expect(q).toMatchObject({ employee_id: e1, work_date: D, owner_tg_id: 111, answer: null });
    const ask = sent(h, '⏰ Your shift is 07:00–15:00, but you clocked in early at 06:20. Is this OT?');
    expect(ask).toHaveLength(1);
    expect(ask[0].body).toMatchObject({ chat_id: CHAT, message_thread_id: 1001 });
    expect((ask[0].body.reply_markup as any).inline_keyboard[0].map((b: any) => b.text)).toEqual(['Yes', 'No']);
    // a colleague answers (default: anyone in the group may answer)
    await h.press({ data: `ot:${q.id}:y`, messageId: q.tg_message_id, fromId: 222, name: 'Nisha', at: lk(D, '06:25') });
    expect(qOf(h, 'EARLY')).toMatchObject({ answer: 'YES', answered_by: 'Nisha', answered_by_tg: 222 });
    expect(sent(h, '✅ Recorded as OT from 06:20')).toHaveLength(1);
    expect(h.tg.some((x) => x.method === 'editMessageText' && String(x.body.text).includes('✓ Yes · Nisha'))).toBe(true);
    await h.send({ text: 'OUT', ts: lk(D, '15:00'), thread: 1001, fromId: 111 });
    expect((await h.session(e1, D))!.ot_ms).toBe(40 * 60000);
    // changed to No → no OT; both answers are in the audit log
    await h.press({ data: `ot:${q.id}:n`, messageId: q.tg_message_id, fromId: 111, name: 'Ali', at: lk(D, '15:05') });
    expect((await h.session(e1, D))!.ot_ms).toBeNull();
    expect(h.db.rows("SELECT actor FROM audit_logs WHERE action = 'OT_QUESTION_ANSWERED' ORDER BY id").map((r: any) => r.actor)).toEqual(['Telegram · Nisha', 'Telegram · Ali']);
  });

  it('only the employee may answer when set so', async () => {
    const { h, e1 } = await fixture();
    await h.req('PUT', '/api/settings/rules', { currency: 'LKR', windowHours: 4, lateAsException: false, botReply: true, answerBy: 'own' });
    await h.roster(e1, D, 'A');
    await h.send({ text: 'IN', ts: lk(D, '06:20'), thread: 1001, fromId: 111 });
    const q = qOf(h, 'EARLY');
    await h.press({ data: `ot:${q.id}:y`, messageId: q.tg_message_id, fromId: 222, name: 'Nisha', at: lk(D, '06:25') });
    expect(qOf(h, 'EARLY').answer).toBeNull();
    expect(h.tg.find((x) => x.method === 'answerCallbackQuery' && x.body.show_alert)?.body.text).toBe('This button is not for you');
    await h.press({ data: `ot:${q.id}:y`, messageId: q.tg_message_id, fromId: 111, name: 'Ali', at: lk(D, '06:26') });
    expect(qOf(h, 'EARLY').answer).toBe('YES');
  });

  it('no clock out 45 min after the shift end: Forgot clock out sets the shift end; changing to OT takes it back and counts OT after the shift', async () => {
    const { h, e1 } = await fixture();
    await h.roster(e1, D, 'A'); // 07:00–15:00
    await h.send({ text: 'IN', ts: lk(D, '06:55'), thread: 1001, fromId: 111 }); // a few minutes early is normal
    expect(qOf(h, 'EARLY')).toBeUndefined(); // < 30 min early → no early question
    await h.cron(lk(D, '15:40'));
    expect(qOf(h, 'LATE')).toBeUndefined();
    await h.cron(lk(D, '15:45')); // 15:00 + 45 min (default), counted from the shift end, not from the clock in
    const q = qOf(h, 'LATE');
    expect(sent(h, '⏰ Your shift is 07:00–15:00. You clocked in at 06:55 and have not clocked out for 8h 50m. Are you on OT?')).toHaveLength(1);
    await h.press({ data: `ot:${q.id}:f`, messageId: q.tg_message_id, fromId: 111, name: 'Ali', at: lk(D, '16:52') });
    expect(await h.session(e1, D)).toMatchObject({ actual_out_at: lk(D, '15:00'), ot_ms: null });
    expect(h.db.get<any>("SELECT status FROM attendance_exceptions WHERE code = 'FORGOT_CLOCK_OUT'")).toEqual({ status: 'OPEN' });
    expect(sent(h, '✅ Recorded: CS forgot clock out — time 15:00.')).toHaveLength(1);
    // he was in fact on OT
    await h.press({ data: `ot:${q.id}:o`, messageId: q.tg_message_id, fromId: 111, name: 'Ali', at: lk(D, '16:55') });
    expect((await h.session(e1, D))!.actual_out_at).toBeNull();
    expect(h.db.get<any>("SELECT COUNT(*) AS n FROM attendance_exceptions WHERE code = 'FORGOT_CLOCK_OUT'").n).toBe(0);
    await h.send({ text: 'OUT', ts: lk(D, '18:00'), thread: 1001, fromId: 111 });
    expect((await h.session(e1, D))!.ot_ms).toBe(3 * 3600000);
    // Still on working → no OT
    await h.press({ data: `ot:${q.id}:s`, messageId: q.tg_message_id, fromId: 111, name: 'Ali', at: lk(D, '18:05') });
    expect((await h.session(e1, D))!.ot_ms).toBeNull();
  });

  it('the "no clock out" time follows the shift end, whatever the clock in; it is set per currency in minutes', async () => {
    const { h, e1, e2 } = await fixture();
    const base = { currency: 'LKR', windowHours: 4, lateAsException: false, botReply: true };
    // 0–480 whole minutes; anything else is refused (never changed silently)
    expect((await h.req('PUT', '/api/settings/rules', { ...base, outAskMin: 481 })).status).toBe(400);
    expect((await h.req('PUT', '/api/settings/rules', { ...base, outAskMin: 12.5 })).status).toBe(400);
    // the unit the admin chose (hours / minutes) is remembered for display; the value is always minutes
    expect((await h.req('PUT', '/api/settings/rules', { ...base, outAskMin: 90, outAskUnit: 'h' })).status).toBe(200);
    expect((await h.req('GET', '/api/meta')).json.rulesCur.LKR).toMatchObject({ outAskMin: 90, outAskUnit: 'h' });
    expect((await h.req('PUT', '/api/settings/rules', { ...base, outAskMin: 30 })).status).toBe(200);
    expect((await h.req('GET', '/api/meta')).json.rulesCur.LKR).toMatchObject({ outAskMin: 30, outAskUnit: 'm' });
    await h.roster(e1, D, 'A'); // 07:00–15:00
    await h.roster(e2, D, 'A');
    await h.send({ text: 'IN', ts: lk(D, '06:58'), thread: 1001, fromId: 111 });
    await h.send({ text: 'IN', ts: lk(D, '08:10'), thread: 1002, fromId: 222 }); // late
    await h.cron(lk(D, '15:25'));
    expect(h.db.get<any>("SELECT COUNT(*) AS n FROM ot_questions WHERE kind = 'LATE'").n).toBe(0);
    await h.cron(lk(D, '15:30')); // 15:00 + 30 → both asked, the late one too (not 08:10 + 9h 45m)
    expect(h.db.rows("SELECT employee_id FROM ot_questions WHERE kind = 'LATE' ORDER BY employee_id").map((r: any) => r.employee_id)).toEqual([e1, e2].sort((a, b) => a - b));
  });

  it('clocked in after the shift ended: asked no sooner than 1 hour after the clock in', async () => {
    const { h, e1 } = await fixture();
    await h.roster(e1, D, 'A'); // 07:00–15:00, window 4 h → a 16:00 clock in still belongs to this shift
    await h.send({ text: 'IN', ts: lk(D, '16:00'), thread: 1001, fromId: 111 });
    await h.cron(lk(D, '16:30'));
    expect(qOf(h, 'LATE')).toBeUndefined();
    await h.cron(lk(D, '17:00'));
    expect(qOf(h, 'LATE')).toBeDefined();
  });

  it('old saved settings without outAskMin fall back to 45 minutes', async () => {
    const { parseSettings } = await import('../src/worker/lib/settings');
    const s = parseSettings([
      { key: 'rules', value: JSON.stringify({ windowHours: 4, lateAsException: false, botReply: true, forgotOutHours: 9.75 }) },
      { key: 'rules_cur', value: JSON.stringify({ PKR: { windowHours: 3, forgotOutHours: 1, forgotOutUnit: 'm' } }) },
    ]);
    expect(s.rules.outAskMin).toBe(45);
    expect(s.rulesCur.PKR.outAskMin).toBe(45);
  });

  it('nobody answers → no OT and an exception; no questions while bot replies are off', async () => {
    const { h, e1, e2 } = await fixture();
    await h.roster(e1, D, 'A');
    await h.send({ text: 'IN', ts: lk(D, '06:20'), thread: 1001, fromId: 111 });
    await h.cron(lk(D, '08:30'));
    expect(h.db.get<any>("SELECT COUNT(*) AS n FROM attendance_exceptions WHERE code = 'OT_NO_ANSWER' AND employee_id = ?", e1).n).toBe(1);
    await h.req('PUT', '/api/settings/rules', { currency: 'LKR', windowHours: 4, lateAsException: false, botReply: false });
    await h.roster(e2, D, 'A');
    await h.send({ text: 'IN', ts: lk(D, '06:10'), thread: 1002, fromId: 222 });
    await h.cron(lk(D, '16:50'));
    expect(h.db.get<any>('SELECT COUNT(*) AS n FROM ot_questions WHERE employee_id = ?', e2).n).toBe(0);
  });

  it('bot messages can be changed in Settings (owner only)', async () => {
    const { h, e1 } = await fixture();
    const { DEFAULT_BOT_TEXTS } = await import('../src/shared/codes');
    expect((await h.req('PUT', '/api/settings/bot-texts', { ...DEFAULT_BOT_TEXTS, earlyQ: 'Hi {name}, shift {shift}, in {in}. OT?' })).status).toBe(200);
    expect((await h.req('GET', '/api/meta')).json.botTexts.earlyQ).toBe('Hi {name}, shift {shift}, in {in}. OT?');
    await h.roster(e1, D, 'A');
    await h.send({ text: 'IN', ts: lk(D, '06:20'), thread: 1001, fromId: 111 });
    expect(sent(h, 'Hi Nimal Perera, shift 07:00–15:00, in 06:20. OT?')).toHaveLength(1);
  });
});

describe('telegram history import — one Telegram account shared by the team', () => {
  it('reads the name in each message (or the message it replies to); names are matched once and remembered', async () => {
    const { h } = await fixture();
    const joan = await h.employee('E005', 'Joan Perera', null);
    const darsh = await h.employee('E006', 'Darsh Kumar', null);
    const daemon = await h.employee('E007', 'Daemon Silva', null);
    const OTHER = -1009998887775;
    const t = (hhmm: string) => String(lk(D, hhmm) / 1000);
    const msg = (id: number, hhmm: string, text: string, reply?: number) => ({ id, type: 'message', date_unixtime: t(hhmm), from: 'ice_csinr1', from_id: 'user8457947482', text, ...(reply ? { reply_to_message_id: reply } : {}) });
    const exp = { name: 'Break Time Records', type: 'public_supergroup', id: Number(String(OTHER).replace('-100', '')), messages: [
      msg(1, '07:00', '🟢 Start of Shift\nClocked in! ⏰\nAgent: Joan\nAssigned: BJ | MP'),
      msg(2, '10:00', 'Taking Break ( joan )', 1),
      msg(3, '10:20', 'RESUME', 2),                  // no name → the message it replies to (Joan)
      msg(4, '07:05', 'IN — Darsh'),
      msg(5, '11:00', 'BREAK — Darsh'),
      msg(6, '07:10', 'IN\nDemon.'),                // a typo: chosen once by the admin
      msg(7, '12:00', 'RESUME'),                     // no name, no reply → chosen one by one
    ] };
    const { readTelegramExport } = await import('../src/shared/tgexport');
    const x = readTelegramExport(exp);
    const body = { chatId: x.chatId, fileName: 'result.json', messages: x.messages, topicsSince: x.topicsSince };
    let plan = (await h.req('POST', '/api/telegram-import', body)).json.plan;
    const by = (p: any) => Object.fromEntries(p.senders.map((s: any) => [s.key, [s.by, s.employeeId]]));
    expect(by(plan)).toEqual({ 'n:joan': ['NAME', joan], 'n:darsh': ['NAME', darsh], 'n:demon': ['NONE', null] });
    expect(plan.rows.find((r: any) => r.id === 3)).toMatchObject({ employeeId: joan, who: 'Joan', result: 'NEW' });
    expect(plan.rows.find((r: any) => r.id === 7)).toMatchObject({ key: 'm:7', result: 'NEED' });
    expect(plan).toMatchObject({ toAdd: 5, need: 2 });
    plan = (await h.req('POST', '/api/telegram-import', { ...body, senders: { 'n:demon': daemon, 'm:7': darsh } })).json.plan;
    expect(plan).toMatchObject({ toAdd: 7, need: 0 });
    await h.req('POST', '/api/telegram-import', { ...body, senders: { 'n:demon': daemon, 'm:7': darsh }, apply: true, reason: 'Shared account history' });
    expect((await h.session(joan, D))).toMatchObject({ actual_in_at: lk(D, '07:00'), break_count: 1 });
    expect((await h.session(daemon, D))!.actual_in_at).toBe(lk(D, '07:10'));
    expect(h.db.get('SELECT employee_id FROM tg_agent_names WHERE name_key = ?', 'demon')).toEqual({ employee_id: daemon });
    expect(h.db.get('SELECT COUNT(*) AS n FROM tg_sender_employees')).toEqual({ n: 0 }); // the shared account itself is never tied to one person
  });
});

describe('telegram history import — group that has bound topics now', () => {
  it('messages from before the first topic was bound are matched by name; later ones outside a topic are not', async () => {
    const { h } = await fixture(); // topics 1001 / 1002 of CHAT are bound at D 05:00
    const joan = await h.employee('E005', 'Joan Perera', null);
    await h.employee('E006', 'Darsh Kumar', null);
    const at = (d: string, hhmm: string) => String(lk(d, hhmm) / 1000);
    const msg = (id: number, ts: string, text: string) => ({ id, type: 'message', date_unixtime: ts, from: 'ice_csinr1', from_id: 'user8457947482', text });
    const exp = { name: 'Break Time Records', type: 'public_supergroup', id: Number(String(CHAT).replace('-100', '')), messages: [
      msg(1, at('2026-10-14', '07:00'), 'IN — Joan'), msg(2, at('2026-10-14', '07:05'), 'IN — Darsh'),
      msg(3, at(D, '08:00'), 'IN — Joan'), // after the topics were bound, outside a topic
    ] };
    const { readTelegramExport } = await import('../src/shared/tgexport');
    const x = readTelegramExport(exp);
    const plan = (await h.req('POST', '/api/telegram-import', { chatId: x.chatId, fileName: 'r.json', messages: x.messages, topicsSince: x.topicsSince })).json.plan;
    expect(plan.rows.find((r: any) => r.id === 1)).toMatchObject({ employeeId: joan, result: 'NEW' });
    expect(plan.rows.find((r: any) => r.id === 3).result).toBe('NOTOPIC');
  });
});

describe('recalculating after a big import', () => {
  it('sessions waiting for the cron can be recalculated right away, a slice per request', async () => {
    const { h, e1 } = await fixture();
    await h.roster(e1, D, 'A');
    await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: 1001 });
    // imported events whose day is still marked dirty (as an import of many days leaves them)
    h.db.x("UPDATE attendance_sessions SET status = 'ABSENT', next_check_at = 0 WHERE employee_id = ?", e1);
    expect((await h.req('GET', '/api/recompute-pending')).json.remaining).toBe(1);
    const r = (await h.req('POST', '/api/recompute-pending', {})).json;
    expect(r).toEqual({ done: 1, remaining: 0 });
    expect((await h.session(e1, D))!.status).not.toBe('ABSENT');
  });
});

describe('bot replies only in bound employee topics', () => {
  it('no reply in General or in a topic that is not bound in the web app (still listed as an exception)', async () => {
    const { h, e1 } = await fixture();
    await h.roster(e1, D, 'A'); // a shift day (an unscheduled day would also get the day-off question)
    const replies = () => h.tg.filter((x) => x.method === 'sendMessage').length;
    await h.send({ text: 'IN', ts: lk(D, '07:00'), thread: null });       // General
    await h.send({ text: 'IN', ts: lk(D, '07:01'), thread: 5555 });       // topic nobody is bound to
    await h.send({ text: 'brek bak', ts: lk(D, '07:02'), thread: 5555 }); // unclear, unbound topic
    expect(replies()).toBe(0);
    expect(h.db.rows("SELECT code FROM attendance_exceptions ORDER BY id").map((r: any) => r.code)).toEqual(expect.arrayContaining(['NO_TOPIC', 'WRONG_TOPIC_UNMAPPED']));
    await h.send({ text: 'IN', ts: lk(D, '07:03'), thread: 1001 });       // the employee's own topic
    expect(replies()).toBe(1);
  });
});

describe('settings access per account (owner-controlled)', () => {
  it('Off / View only / Can edit per tab, checked on the server; caps and defaults', async () => {
    const { h } = await fixture();
    await h.setupBot('LKR');
    // a new account starts with nothing; the owner turns tabs on
    expect((await h.req('POST', '/api/admins', { username: 'lead', password: 'lead-password-12', role: 'admin', currencies: ['LKR'],
      settingsPerms: { msgs: 'v', bot: 'e', rules: 'e' } })).status).toBe(200);
    // Bot Setting is capped at view only
    const lead = (await h.req('GET', '/api/admins')).json.rows.find((r: any) => r.username === 'lead');
    expect(lead.perms).toEqual({ msgs: 'v', bot: 'v', rules: 'e' });
    const ownerCookie = h.cookie;

    await h.login('lead', 'lead-password-12');
    expect((await h.req('GET', '/api/meta')).json.user.perms).toEqual({ msgs: 'v', bot: 'v', rules: 'e' });
    // view only: can read, cannot save
    const t = { ...(await h.req('GET', '/api/meta')).json.botTexts, scheduled: 'changed' };
    const no = await h.req('PUT', '/api/settings/bot-texts', t);
    expect(no.status).toBe(403);
    expect(no.json.error).toBe('NO_SETTING_ACCESS');
    // Bot Setting view: rows without any part of the token; changes refused
    const bots = await h.req('GET', '/api/bots');
    expect(bots.status).toBe(200);
    expect(bots.json.rows[0].tokenLast4).toBeNull();
    expect((await h.req('POST', '/api/bots/LKR/rotate')).status).toBe(403);
    // off: hidden and refused
    expect((await h.req('PUT', '/api/settings/keywords', { CLOCK_IN: ['IN'], BREAK_START: ['BREAK'], BREAK_END: ['RESUME'], CLOCK_OUT: ['OUT'] })).status).toBe(403);
    expect((await h.req('POST', '/api/roster-codes', { code: 'ZZ', name: 'Test', color: 1 })).status).toBe(403);
    expect((await h.req('GET', '/api/admins')).status).toBe(403);

    // the owner gives "Can edit" on Bot messages: the save now works and the change is audited
    h.cookie = ownerCookie;
    expect((await h.req('PUT', `/api/admins/${lead.id}`, { role: 'admin', isActive: true, currencies: ['LKR'], settingsPerms: { msgs: 'e', rules: 'e' } })).status).toBe(200);
    const audit = h.db.get<{ before_json: string; after_json: string }>("SELECT before_json, after_json FROM audit_logs WHERE action = 'ADMIN_USER_UPDATED' ORDER BY id DESC LIMIT 1")!;
    expect(JSON.parse(audit.before_json).settings).toBe('Attendance rules: Can edit · Bot messages: View only · Bot Setting: View only');
    expect(JSON.parse(audit.after_json).settings).toBe('Attendance rules: Can edit · Bot messages: Can edit');
    await h.login('lead', 'lead-password-12');
    expect((await h.req('PUT', '/api/settings/bot-texts', t)).status).toBe(200);
    expect((await h.req('GET', '/api/bots')).status).toBe(403);   // Bot Setting turned off again

    // a read-only account is capped at view only
    h.cookie = ownerCookie;
    expect((await h.req('POST', '/api/admins', { username: 'look', password: 'look-password-12', role: 'viewer', currencies: null, settingsPerms: { msgs: 'e', kw: 'e' } })).status).toBe(200);
    expect((await h.req('GET', '/api/admins')).json.rows.find((r: any) => r.username === 'look').perms).toEqual({ msgs: 'v', kw: 'v' });
    // an account saved before this existed keeps what it had: Attendance rules of its own currencies
    h.db.x("UPDATE admin_users SET settings_perms = NULL WHERE username = 'lead'");
    expect((await h.req('GET', '/api/admins')).json.rows.find((r: any) => r.username === 'lead').perms).toEqual({ rules: 'e' });
    // saving without settingsPerms leaves them unchanged
    expect((await h.req('PUT', `/api/admins/${lead.id}`, { role: 'admin', isActive: true, currencies: ['LKR'] })).status).toBe(200);
    expect((await h.req('GET', '/api/admins')).json.rows.find((r: any) => r.username === 'lead').perms).toEqual({ rules: 'e' });
  });
});

describe('Admin accounts opened to another account', () => {
  it('can manage accounts within its currencies, but never permissions, the owner or itself', async () => {
    const { h } = await fixture();
    expect((await h.req('POST', '/api/admins', { username: 'hrdesk', password: 'hr-password-123', role: 'admin', currencies: ['LKR'], settingsPerms: { admins: 'v' } })).status).toBe(200);
    expect((await h.req('POST', '/api/admins', { username: 'staff', password: 'staff-password-1', role: 'admin', currencies: ['LKR'], settingsPerms: { rules: 'e' } })).status).toBe(200);
    const ownerCookie = h.cookie;
    const ids = Object.fromEntries((await h.req('GET', '/api/admins')).json.rows.map((r: any) => [r.username, r.id]));

    // view only: sees the list, cannot change anything
    await h.login('hrdesk', 'hr-password-123');
    expect((await h.req('GET', '/api/admins')).status).toBe(200);
    expect((await h.req('POST', '/api/admins', { username: 'x1', password: 'x1-password-123', role: 'admin', currencies: ['LKR'] })).status).toBe(403);

    h.cookie = ownerCookie;
    expect((await h.req('PUT', `/api/admins/${ids.hrdesk}`, { role: 'admin', isActive: true, currencies: ['LKR'], settingsPerms: { admins: 'e' } })).status).toBe(200);
    await h.login('hrdesk', 'hr-password-123');
    // adds an account: any Settings access it sends is ignored (every tab off until the owner opens them)
    expect((await h.req('POST', '/api/admins', { username: 'new1', password: 'new1-password-12', role: 'admin', currencies: ['LKR'], settingsPerms: { msgs: 'e', admins: 'e' } })).status).toBe(200);
    expect((await h.req('GET', '/api/admins')).json.rows.find((r: any) => r.username === 'new1').perms).toEqual({});
    // only its own currencies
    expect((await h.req('POST', '/api/admins', { username: 'new2', password: 'new2-password-12', role: 'admin', currencies: null })).status).toBe(403);
    expect((await h.req('POST', '/api/admins', { username: 'new3', password: 'new3-password-12', role: 'admin', currencies: ['MYR'] })).status).toBe(403);
    // edits another account (password, status) but its Settings access stays as the owner set it
    expect((await h.req('PUT', `/api/admins/${ids.staff}`, { role: 'admin', isActive: true, currencies: ['LKR'], password: 'staff-new-pass-1', settingsPerms: { msgs: 'e', admins: 'e' } })).status).toBe(200);
    expect((await h.req('GET', '/api/admins')).json.rows.find((r: any) => r.username === 'staff').perms).toEqual({ rules: 'e' });
    // never the owner, never itself
    expect((await h.req('PUT', `/api/admins/${ids.owner}`, { role: 'admin', isActive: true, currencies: null, password: 'owner-new-pass-1' })).status).toBe(403);
    expect((await h.req('PUT', `/api/admins/${ids.hrdesk}`, { role: 'admin', isActive: true, currencies: ['LKR'], settingsPerms: { msgs: 'e', admins: 'e' } })).status).toBe(403);
    // the owner still has the last word
    h.cookie = ownerCookie;
    ids.new1 = (await h.req('GET', '/api/admins')).json.rows.find((r: any) => r.username === 'new1').id;
    expect((await h.req('PUT', `/api/admins/${ids.new1}`, { role: 'admin', isActive: true, currencies: ['LKR'], settingsPerms: { msgs: 'e' } })).status).toBe(200);
    expect((await h.req('GET', '/api/admins')).json.rows.find((r: any) => r.username === 'new1').perms).toEqual({ msgs: 'e' });
  });
});
