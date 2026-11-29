import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { computeIpRef, createDotBridge } from '../src/dot-bridge.mjs';

function setupFixture({ sameToken = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dot-bridge-test-'));
  const now = Date.parse('2026-11-30T01:00:00Z');
  const auditToken = 'a'.repeat(48);
  const banToken = sameToken ? auditToken : 'b'.repeat(48);
  const secret = 'test-ops-secret-0123456789abcdef';

  const configPath = join(dir, 'dot-bridge.json');
  const fairuseAlertsPath = join(dir, 'fairuse_alerts.json');
  const fairuseStatePath = join(dir, 'fairuse_state.json');
  const healthPath = join(dir, 'health.json');
  const banFilePath = join(dir, 'ip_bans.json');
  const keyMapPath = join(dir, 'ip_key_map.json');
  const usageDbPath = join(dir, 'usage.sqlite');

  writeFileSync(configPath, JSON.stringify({
    audit_token: auditToken,
    ban_token: banToken,
    exempt_ips: ['203.0.113.99'],
    exempt_key_prefixes: ['exemptkey1234567'],
  }));

  writeFileSync(healthPath, JSON.stringify({ status: 'ok', active: true }));

  writeFileSync(fairuseAlertsPath, JSON.stringify({
    version: 1,
    updated_at: '2026-11-29T23:00:00Z',
    alerts: [
      {
        id: 'alert_abuser_1',
        kind: 'same_ua_multi_key',
        severity: 'high',
        detected_at: '2026-11-29T22:30:00Z',
        masked_ip: '198.51.*.*',
        ip_bucket_hash: 'bucket123456',
        key_prefixes: ['abuserkey0001', 'abuserkey0002', 'abuserkey0003'],
        evidence: 'raw 198.51.100.77 sk-secretkey123456789',
      },
    ],
  }));

  writeFileSync(fairuseStatePath, JSON.stringify({
    version: 1,
    day: '2026-11-30',
    updated_at: '2026-11-30T00:55:00Z',
    blocked_today: 0,
    persons: {
      '198.51.100.77|claude-cli': {
        requests: 40,
        eq_tokens: 9000000,
        input_tokens: 4000000,
        output_tokens: 200000,
        cache_tokens: 100000,
        last_seen_at: '2026-11-30T00:50:00Z',
        quarantine_until: '0001-01-01T00:00:00Z',
      },
      '203.0.113.99|codex-tui': {
        requests: 80,
        eq_tokens: 50000000,
        input_tokens: 30000000,
        output_tokens: 500000,
        cache_tokens: 29000000,
        last_seen_at: '2026-11-30T00:52:00Z',
        quarantine_until: '0001-01-01T00:00:00Z',
      },
      '192.0.2.55|go-http-client': {
        requests: 5,
        eq_tokens: 1000,
        input_tokens: 900,
        output_tokens: 100,
        cache_tokens: 0,
        last_seen_at: '2026-11-30T00:40:00Z',
        quarantine_until: '0001-01-01T00:00:00Z',
      },
    },
  }));

  writeFileSync(banFilePath, JSON.stringify({
    version: 1,
    updated_at: '2026-11-28T19:37:38Z',
    records: [
      {
        ban_key: '103.151.173.99',
        last_ip: '103.151.173.99',
        strikes: 3,
        first_strike_at: '2026-11-26T14:52:17Z',
        last_strike_at: '2026-11-26T14:52:17Z',
        banned: true,
        permanent: true,
        banned_at: '2026-11-26T14:52:17Z',
        ban_expires_at: '0001-01-01T00:00:00Z',
        last_rule_id: 'manual-ban-multi-key-abuse',
        last_evidence: 'multi-key farm',
        blocked_hits: 42,
      },
    ],
  }));

  writeFileSync(keyMapPath, JSON.stringify({
    by_ip: {
      '198.51.100.77': 'abuserkey0001aaa',
      '203.0.113.99': 'exemptkey1234567',
    },
  }));

  const db = new DatabaseSync(usageDbPath);
  db.exec(`
    CREATE TABLE usage_monitoring_event_projection_v1 (
      event_id INTEGER PRIMARY KEY,
      timestamp_ms INTEGER NOT NULL,
      model TEXT NOT NULL,
      requested_model TEXT NOT NULL DEFAULT '',
      api_key_hash TEXT NOT NULL,
      failed INTEGER NOT NULL,
      input_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      cached_tokens INTEGER NOT NULL,
      total_tokens INTEGER NOT NULL
    );
  `);
  db.prepare(`
    INSERT INTO usage_monitoring_event_projection_v1
      (event_id, timestamp_ms, model, requested_model, api_key_hash, failed, input_tokens, output_tokens, cached_tokens, total_tokens)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(1, now - 3600_000, 'gpt-6.2-astra', 'gpt-6.2-astra', 'hash_normal_1', 0, 100000, 2000, 90000, 102000);
  db.close();

  const journalLines = [
    JSON.stringify({
      time: '2026-11-30T00:30:00Z',
      decision: 'allow',
      client_ip: '203.0.113.99',
      api_key_hash: 'exemptkey1234567',
      model: 'gpt-6.2-astra',
      path: '/v1/responses',
    }),
    JSON.stringify({
      time: '2026-11-30T00:35:00Z',
      decision: 'ip_banned',
      client_ip: '103.151.173.99',
      api_key_hash: 'bannedkey000001',
      model: '',
      path: '/v1/responses',
    }),
  ];

  const bridge = createDotBridge({
    configPath,
    fairuseAlertsPath,
    fairuseStatePath,
    healthPath,
    usageDbPath,
    banFilePath,
    keyMapPath,
    secret,
    clock: () => now,
    readJournal: async () => ({ available: true, lines: journalLines }),
  });

  return { dir, bridge, auditToken, banToken, secret, banFilePath };
}

test('GET /_pool/audit enforces audit_token and masks all raw IPs', async () => {
  const { dir, bridge, auditToken, banToken } = setupFixture();
  try {
    const noAuth = await bridge.fetch(new Request('http://127.0.0.1:8318/_pool/audit'));
    assert.equal(noAuth.status, 401);

    const wrongToken = await bridge.fetch(new Request('http://127.0.0.1:8318/_pool/audit', {
      headers: { Authorization: `Bearer ${banToken}` },
    }));
    assert.equal(wrongToken.status, 401);

    const ok = await bridge.fetch(new Request('http://127.0.0.1:8318/_pool/audit?hours=24', {
      headers: { Authorization: `Bearer ${auditToken}` },
    }));
    assert.equal(ok.status, 200);
    const text = await ok.text();

    // Strict privacy check: zero raw IPs or sk- keys may appear anywhere in audit JSON
    assert.equal(text.includes('198.51.100.77'), false);
    assert.equal(text.includes('203.0.113.99'), false);
    assert.equal(text.includes('192.0.2.55'), false);
    assert.equal(text.includes('103.151.173.99'), false);
    assert.equal(text.includes('sk-secretkey'), false);

    const body = JSON.parse(text);
    assert.equal(body.fairuse_alerts.window_count, 1);
    assert.equal(body.fairuse_state.top_persons.length, 3);
    assert.equal(body.usage_top_keys.available, true);
    assert.equal(body.usage_top_keys.rows[0].api_key_hash, 'hash_normal_1');
    assert.equal(body.prompt_guard_journal.decisions.allow, 1);
    assert.equal(body.prompt_guard_journal.decisions.ip_banned, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /_pool/ban enforces distinct ban_token, VPS evidence verification, exemptions, dry_run, and atomic write', async () => {
  const { dir, bridge, auditToken, banToken, secret, banFilePath } = setupFixture();
  try {
    const abuserRef = computeIpRef(secret, '198.51.100.77');
    const exemptRef = computeIpRef(secret, '203.0.113.99');
    const innocentRef = computeIpRef(secret, '192.0.2.55');

    // audit_token rejected on /_pool/ban
    const wrongRole = await bridge.fetch(new Request('http://127.0.0.1:8318/_pool/ban', {
      method: 'POST',
      headers: { Authorization: `Bearer ${auditToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ip_ref: abuserRef, alert_id: 'alert_abuser_1' }),
    }));
    assert.equal(wrongRole.status, 401);

    // uncorroborated innocent IP rejected with 422
    const unverified = await bridge.fetch(new Request('http://127.0.0.1:8318/_pool/ban', {
      method: 'POST',
      headers: { Authorization: `Bearer ${banToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ip_ref: innocentRef }),
    }));
    assert.equal(unverified.status, 422);

    // exempt IP rejected with 403
    const exemptRes = await bridge.fetch(new Request('http://127.0.0.1:8318/_pool/ban', {
      method: 'POST',
      headers: { Authorization: `Bearer ${banToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ip_ref: exemptRef }),
    }));
    assert.equal(exemptRes.status, 403);

    // dry_run verifies without mutating ip_bans.json
    const dryRes = await bridge.fetch(new Request('http://127.0.0.1:8318/_pool/ban', {
      method: 'POST',
      headers: { Authorization: `Bearer ${banToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ip_ref: abuserRef, alert_id: 'alert_abuser_1', dry_run: true }),
    }));
    assert.equal(dryRes.status, 200);
    const dryBody = await dryRes.json();
    assert.equal(dryBody.dry_run, true);
    assert.equal(dryBody.verified, true);
    assert.equal(JSON.parse(readFileSync(banFilePath, 'utf8')).records.length, 1);

    // real ban writes ip_bans.json atomically and preserves prior records
    const banRes = await bridge.fetch(new Request('http://127.0.0.1:8318/_pool/ban', {
      method: 'POST',
      headers: { Authorization: `Bearer ${banToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ip_ref: abuserRef,
        alert_id: 'alert_abuser_1',
        rule_id: 'manual-ban-multi-key-abuse',
        evidence: 'multi-key farm confirmed',
      }),
    }));
    assert.equal(banRes.status, 200);
    const banBody = await banRes.json();
    assert.equal(banBody.ok, true);
    assert.equal(banBody.masked_ip, '198.51.*.*');

    const saved = JSON.parse(readFileSync(banFilePath, 'utf8'));
    assert.equal(saved.records.length, 2);
    const added = saved.records.find(r => r.ban_key === '198.51.100.77');
    assert.equal(added.banned, true);
    assert.equal(added.permanent, true);
    assert.equal(added.strikes, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /_pool/ban refuses with 503 when ban_token equals audit_token', async () => {
  const { dir, bridge, banToken, secret } = setupFixture({ sameToken: true });
  try {
    const abuserRef = computeIpRef(secret, '198.51.100.77');
    const res = await bridge.fetch(new Request('http://127.0.0.1:8318/_pool/ban', {
      method: 'POST',
      headers: { Authorization: `Bearer ${banToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ip_ref: abuserRef }),
    }));
    assert.equal(res.status, 503);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
