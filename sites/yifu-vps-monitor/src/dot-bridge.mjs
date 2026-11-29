import { createHmac, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { maskIp, normalizeTimestamp, sanitizeBanStore, sanitizeEvidence } from './ban-board.mjs';

const execFileAsync = promisify(execFile);

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const MAX_BAN_BODY_BYTES = 8 * 1024;
const MIN_TOKEN_LENGTH = 24;

function safeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  if (expected.length < MIN_TOKEN_LENGTH || provided.length !== expected.length) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function extractBearer(request) {
  const raw = request.headers.get('Authorization') || '';
  const match = raw.match(/^Bearer\s+([^\s]+)$/i);
  return match ? match[1].trim() : '';
}

function expandIpv6(address) {
  const clean = String(address || '').trim().toLowerCase().split('%')[0];
  if (!clean.includes(':')) return null;
  let working = clean;
  const lastColon = working.lastIndexOf(':');
  const tail = working.slice(lastColon + 1);
  if (tail.includes('.')) {
    const m = tail.match(IPV4_RE);
    if (!m) return null;
    const nums = m.slice(1).map(Number);
    if (nums.some(n => n > 255)) return null;
    const hi = ((nums[0] << 8) | nums[1]).toString(16);
    const lo = ((nums[2] << 8) | nums[3]).toString(16);
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const parts = working.split('::');
  if (parts.length > 2) return null;
  const left = parts[0] ? parts[0].split(':') : [];
  const right = parts[1] ? parts[1].split(':') : [];
  if (parts.length === 1 && left.length !== 8) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return null;
  const groups = parts.length === 2 ? [...left, ...Array(missing).fill('0'), ...right] : left;
  if (groups.length !== 8 || groups.some(g => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map(g => g.replace(/^0+/, '') || '0');
}

export function normalizeIpHost(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  const slashIdx = text.indexOf('/');
  const host = (slashIdx >= 0 ? text.slice(0, slashIdx) : text).trim();
  const v4 = host.match(IPV4_RE);
  if (v4) {
    const nums = v4.slice(1).map(Number);
    if (nums.every(n => n >= 0 && n <= 255)) return nums.join('.');
    return '';
  }
  const v6 = expandIpv6(host);
  if (!v6) return '';
  if (v6.slice(0, 5).every(g => g === '0') && v6[5] === 'ffff') {
    const hi = parseInt(v6[6], 16);
    const lo = parseInt(v6[7], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return v6.join(':');
}

export function normalizeBanKey(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  const slashIdx = text.indexOf('/');
  if (slashIdx >= 0) {
    const host = text.slice(0, slashIdx).trim();
    const prefix = Number(text.slice(slashIdx + 1).trim());
    const v4 = host.match(IPV4_RE);
    if (v4 && Number.isInteger(prefix) && prefix >= 0 && prefix <= 32) {
      const nums = v4.slice(1).map(Number);
      if (nums.every(n => n >= 0 && n <= 255)) {
        return prefix === 32 ? nums.join('.') : `${nums.join('.')}/${prefix}`;
      }
    }
    const v6 = expandIpv6(host);
    if (v6 && Number.isInteger(prefix) && prefix >= 0 && prefix <= 128) {
      if (prefix === 64) {
        return `${v6.slice(0, 4).join(':')}::/64`;
      }
      return `${v6.join(':')}/${prefix}`;
    }
    return '';
  }
  const normalized = normalizeIpHost(text);
  if (!normalized) return '';
  if (IPV4_RE.test(normalized)) return normalized;
  const v6 = expandIpv6(normalized);
  if (!v6) return '';
  return `${v6.slice(0, 4).join(':')}::/64`;
}

export function isPrivateOrReservedIp(raw) {
  const host = normalizeIpHost(raw);
  if (!host) return true;
  const v4 = host.match(IPV4_RE);
  if (v4) {
    const [a, b] = v4.slice(1).map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  const v6 = expandIpv6(host);
  if (!v6) return true;
  if (v6.every(g => g === '0')) return true;
  if (v6.slice(0, 7).every(g => g === '0') && v6[7] === '1') return true;
  const first = parseInt(v6[0], 16);
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10
  return false;
}

export function computeIpRef(secret, rawIp) {
  const normalized = normalizeBanKey(rawIp) || normalizeIpHost(rawIp);
  if (!normalized) return '';
  return createHmac('sha256', String(secret || 'dot-ip-ref-salt'))
    .update(`dot-ip-ref-v1\n${normalized}`)
    .digest('hex')
    .slice(0, 16);
}

async function readJsonSafe(filePath) {
  if (!filePath) return null;
  try {
    const raw = await readFile(filePath, 'utf8');
    if (!raw.trim()) return null;
    return JSON.parse(raw);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

async function defaultReadJournal(hours) {
  try {
    const { stdout } = await execFileAsync(
      'journalctl',
      ['-u', 'yifu-prompt-guard', '--since', `${hours} hours ago`, '--no-pager', '-o', 'cat'],
      { maxBuffer: 16 * 1024 * 1024, timeout: 5000 }
    );
    return { available: true, lines: String(stdout || '').split('\n').filter(Boolean) };
  } catch (error) {
    return { available: false, error: error?.code || error?.name || 'unavailable', lines: [] };
  }
}

function readUsageTopKeys(usageDbPath, sinceMs) {
  if (!usageDbPath) return { available: false, rows: [] };
  let db;
  try {
    db = new DatabaseSync(usageDbPath, { readOnly: true, timeout: 2000 });
    db.exec('PRAGMA query_only = ON');
    const rows = db.prepare(`
      SELECT
        trim(api_key_hash) AS api_key_hash,
        count(*) AS requests,
        sum(CASE WHEN failed <> 0 THEN 1 ELSE 0 END) AS failed,
        sum(coalesce(input_tokens, 0)) AS input_tokens,
        sum(coalesce(output_tokens, 0)) AS output_tokens,
        sum(coalesce(cached_tokens, 0)) AS cached_tokens,
        sum(coalesce(total_tokens, 0)) AS total_tokens,
        count(DISTINCT coalesce(nullif(requested_model, ''), model)) AS distinct_models,
        max(timestamp_ms) AS last_seen_ms
      FROM usage_monitoring_event_projection_v1
      WHERE timestamp_ms >= ? AND trim(api_key_hash) <> ''
      GROUP BY trim(api_key_hash)
      ORDER BY total_tokens DESC, requests DESC
      LIMIT 20
    `).all(sinceMs);
    return {
      available: true,
      rows: rows.map(row => {
        const input = Number(row.input_tokens) || 0;
        const cached = Number(row.cached_tokens) || 0;
        const ratio = input > 0 ? Math.min(1, Math.round((cached / input) * 10000) / 10000) : 0;
        return {
          api_key_hash: String(row.api_key_hash || ''),
          requests: Number(row.requests) || 0,
          failed: Number(row.failed) || 0,
          input_tokens: input,
          output_tokens: Number(row.output_tokens) || 0,
          cached_tokens: cached,
          total_tokens: Number(row.total_tokens) || 0,
          cache_hit_ratio: ratio,
          distinct_models: Number(row.distinct_models) || 0,
          last_seen_at: Number.isFinite(Number(row.last_seen_ms)) ? new Date(Number(row.last_seen_ms)).toISOString() : null,
        };
      }),
    };
  } catch (error) {
    return { available: false, error: error?.code || error?.name || 'unavailable', rows: [] };
  } finally {
    try { db?.close(); } catch {}
  }
}

function sanitizeAlert(alert) {
  const masked = alert?.masked_ip
    ? (alert.masked_ip.includes('*') ? String(alert.masked_ip) : maskIp(alert.masked_ip).masked)
    : maskIp(alert?.ip || alert?.client_ip || '').masked;
  const prefixes = Array.isArray(alert?.key_prefixes)
    ? alert.key_prefixes.map(v => String(v || '').trim()).filter(Boolean)
    : [];
  return {
    id: String(alert?.id || ''),
    kind: String(alert?.kind || 'unknown'),
    severity: String(alert?.severity || 'medium'),
    detected_at: normalizeTimestamp(alert?.detected_at) || String(alert?.detected_at || ''),
    masked_ip: masked,
    ip_bucket_hash: String(alert?.ip_bucket_hash || ''),
    key_count: Number(alert?.key_count) || prefixes.length,
    key_prefixes: prefixes.slice(0, 20),
    evidence: sanitizeEvidence(alert?.evidence || alert?.summary || alert?.reason || ''),
  };
}

function summarizeFairuseState(state, ipRefSecret) {
  if (!state || typeof state !== 'object') {
    return { available: false, day: null, updated_at: null, blocked_today: 0, top_persons: [], top_keys: [], top_prompt_clusters: [] };
  }
  const persons = [];
  if (state.persons && typeof state.persons === 'object') {
    for (const [compound, entry] of Object.entries(state.persons)) {
      if (!entry || typeof entry !== 'object') continue;
      const pipe = compound.indexOf('|');
      const rawIp = pipe >= 0 ? compound.slice(0, pipe) : compound;
      const ua = pipe >= 0 ? compound.slice(pipe + 1) : 'unknown';
      persons.push({
        masked_ip: maskIp(rawIp).masked,
        ip_ref: computeIpRef(ipRefSecret, rawIp),
        ua: String(ua || 'unknown').slice(0, 64),
        requests: Number(entry.requests) || 0,
        eq_tokens: Number(entry.eq_tokens) || 0,
        input_tokens: Number(entry.input_tokens) || 0,
        output_tokens: Number(entry.output_tokens) || 0,
        cache_tokens: Number(entry.cache_tokens) || 0,
        last_seen_at: normalizeTimestamp(entry.last_seen_at),
        quarantine_until: normalizeTimestamp(entry.quarantine_until),
      });
    }
  }
  persons.sort((a, b) => b.eq_tokens - a.eq_tokens || b.requests - a.requests);

  const keys = [];
  if (state.keys && typeof state.keys === 'object') {
    for (const [keyPrefix, entry] of Object.entries(state.keys)) {
      if (!entry || typeof entry !== 'object') continue;
      keys.push({
        key_prefix: String(keyPrefix).slice(0, 32),
        requests: Number(entry.requests) || 0,
        eq_tokens: Number(entry.eq_tokens) || 0,
        last_seen_at: normalizeTimestamp(entry.last_seen_at),
        quarantine_until: normalizeTimestamp(entry.quarantine_until),
      });
    }
  }
  keys.sort((a, b) => b.eq_tokens - a.eq_tokens || b.requests - a.requests);

  const clusterSource = state.prompt_clusters || state.clusters || null;
  const clusters = [];
  if (clusterSource && typeof clusterSource === 'object') {
    for (const [fp, entry] of Object.entries(clusterSource)) {
      if (!entry || typeof entry !== 'object') continue;
      clusters.push({
        prompt_fp: String(fp).slice(0, 32),
        requests: Number(entry.requests) || 0,
        eq_tokens: Number(entry.eq_tokens) || 0,
        distinct_keys: Number(entry.distinct_keys || (Array.isArray(entry.keys) ? entry.keys.length : 0)) || 0,
        last_seen_at: normalizeTimestamp(entry.last_seen_at),
      });
    }
  }
  clusters.sort((a, b) => b.requests - a.requests || b.eq_tokens - a.eq_tokens);

  return {
    available: true,
    day: state.day || null,
    updated_at: normalizeTimestamp(state.updated_at),
    blocked_today: Number(state.blocked_today) || 0,
    top_persons: persons.slice(0, 20),
    top_keys: keys.slice(0, 20),
    top_prompt_clusters: clusters.slice(0, 20),
  };
}

function parseJournal(journalResult, ipRefSecret) {
  if (!journalResult || !journalResult.available) {
    return {
      available: false,
      error: journalResult?.error || 'unavailable',
      decisions: {},
      blocked_by_ip: [],
      rule_triggers: [],
      rawIpIndex: new Map(),
      triggersByBanKey: new Map(),
      keysByBanKey: new Map(),
    };
  }
  const decisions = {};
  const blockedMap = new Map();
  const ruleTriggers = [];
  const rawIpIndex = new Map();
  const triggersByBanKey = new Map();
  const keysByBanKey = new Map();

  for (const line of journalResult.lines || []) {
    const start = line.indexOf('{');
    if (start < 0) continue;
    let obj;
    try { obj = JSON.parse(line.slice(start)); } catch { continue; }
    if (!obj || typeof obj !== 'object') continue;

    const decision = String(obj.decision || '').trim();
    const rawIp = String(obj.client_ip || '').trim();
    const keyHash = String(obj.api_key_hash || '').trim().toLowerCase();
    const banKey = rawIp ? normalizeBanKey(rawIp) : '';

    if (rawIp && banKey) {
      const ref = computeIpRef(ipRefSecret, rawIp);
      if (ref && !rawIpIndex.has(ref)) rawIpIndex.set(ref, rawIp);
      if (keyHash) {
        if (!keysByBanKey.has(banKey)) keysByBanKey.set(banKey, new Set());
        keysByBanKey.get(banKey).add(keyHash);
      }
    }

    if (!decision) continue;
    decisions[decision] = (decisions[decision] || 0) + 1;

    if (decision !== 'allow') {
      const masked = maskIp(rawIp).masked;
      const ref = rawIp ? computeIpRef(ipRefSecret, rawIp) : '';
      const groupKey = ref || masked;
      let agg = blockedMap.get(groupKey);
      if (!agg) {
        agg = { masked_ip: masked, ip_ref: ref, count: 0, last_seen_at: null, last_decision: decision, keySet: new Set() };
        blockedMap.set(groupKey, agg);
      }
      agg.count += 1;
      agg.last_decision = decision;
      const ts = normalizeTimestamp(obj.time);
      if (ts && (!agg.last_seen_at || ts > agg.last_seen_at)) agg.last_seen_at = ts;
      if (keyHash) agg.keySet.add(keyHash);

      if (decision !== 'ip_banned') {
        if (banKey) triggersByBanKey.set(banKey, (triggersByBanKey.get(banKey) || 0) + 1);
        ruleTriggers.push({
          time: ts,
          decision,
          rule_id: String(obj.rule_id || obj.matched_rule || obj.reason || 'unknown').slice(0, 64),
          masked_ip: masked,
          ip_ref: ref,
          api_key_hash: keyHash,
          model: String(obj.model || '').slice(0, 64),
          path: String(obj.path || '').slice(0, 64),
        });
      }
    }
  }

  const blockedByIp = [...blockedMap.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 20)
    .map(({ keySet, ...rest }) => ({ ...rest, key_prefixes: [...keySet].slice(0, 10) }));

  return {
    available: true,
    decisions,
    blocked_by_ip: blockedByIp,
    rule_triggers: ruleTriggers.slice(-30).reverse(),
    rawIpIndex,
    triggersByBanKey,
    keysByBanKey,
  };
}

async function atomicWriteJson(filePath, data) {
  const dir = dirname(filePath);
  const tmpPath = join(dir, `.dot-bridge-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`);
  const payload = JSON.stringify(data, null, 2) + '\n';
  let handle;
  try {
    handle = await open(tmpPath, 'w', 0o600);
    await handle.writeFile(payload, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(tmpPath, filePath);
  } catch (error) {
    if (handle) { try { await handle.close(); } catch {} }
    try { await unlink(tmpPath); } catch {}
    throw error;
  }
}

function collectIpMapEntries(ipKeyMap) {
  const byIp = ipKeyMap && typeof ipKeyMap === 'object'
    ? (ipKeyMap.by_ip && typeof ipKeyMap.by_ip === 'object' ? ipKeyMap.by_ip : ipKeyMap)
    : {};
  const result = new Map();
  for (const [rawIp, val] of Object.entries(byIp)) {
    const banKey = normalizeBanKey(rawIp);
    if (!banKey) continue;
    if (!result.has(banKey)) result.set(banKey, { rawIp, keys: new Set() });
    const entry = result.get(banKey);
    if (typeof val === 'string' && val.trim()) {
      entry.keys.add(val.trim().toLowerCase());
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string' && item.trim()) entry.keys.add(item.trim().toLowerCase());
      }
    }
  }
  return result;
}

export function createDotBridge({
  root = process.env.YIFU_ROOT || '/opt/yifu-cpa',
  configPath = process.env.YIFU_DOT_BRIDGE_CONFIG || join(root, 'private/dot-bridge.json'),
  fairuseAlertsPath = join(root, 'data/fairuse_alerts.json'),
  fairuseStatePath = join(root, 'data/fairuse_state.json'),
  healthPath = join(root, 'data/health.json'),
  usageDbPath = join(root, 'plus/usage.sqlite'),
  banFilePath = process.env.YIFU_PROMPT_GUARD_BANS || '/var/lib/yifu-prompt-guard/ip_bans.json',
  keyMapPath = process.env.YIFU_PROMPT_GUARD_KEY_MAP || '/var/lib/yifu-prompt-guard/ip_key_map.json',
  secret = '',
  readJournal = defaultReadJournal,
  clock = () => Date.now(),
} = {}) {
  const reply = (status, body) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

  async function loadConfig() {
    try {
      const parsed = await readJsonSafe(configPath);
      if (!parsed || typeof parsed !== 'object') return null;
      return parsed;
    } catch {
      return null;
    }
  }

  async function handleAudit(request, config) {
    const token = extractBearer(request);
    if (!safeTokenEqual(token, config.audit_token)) {
      return reply(401, { error: 'Unauthorized' });
    }
    const url = new URL(request.url);
    const rawHours = Number(url.searchParams.get('hours') || 24);
    const hours = Number.isFinite(rawHours) ? Math.min(168, Math.max(1, Math.floor(rawHours))) : 24;
    const now = clock();
    const sinceMs = now - hours * 3600 * 1000;
    const ipRefSecret = secret || config.audit_token;

    const [health, rawAlerts, rawState, rawBans, ipKeyMap, journalRaw] = await Promise.all([
      readJsonSafe(healthPath).catch(() => null),
      readJsonSafe(fairuseAlertsPath).catch(() => null),
      readJsonSafe(fairuseStatePath).catch(() => null),
      readJsonSafe(banFilePath).catch(() => null),
      readJsonSafe(keyMapPath).catch(() => null),
      readJournal(hours).catch(err => ({ available: false, error: err?.code || 'unavailable', lines: [] })),
    ]);

    const allAlerts = Array.isArray(rawAlerts?.alerts) ? rawAlerts.alerts : [];
    const sanitizedAll = allAlerts.map(sanitizeAlert);
    const windowAlerts = sanitizedAll.filter(a => {
      const ts = Date.parse(a.detected_at || '');
      return Number.isFinite(ts) && ts >= sinceMs;
    });

    const journal = parseJournal(journalRaw, ipRefSecret);
    const usageTopKeys = readUsageTopKeys(usageDbPath, sinceMs);
    const banBoard = sanitizeBanStore(rawBans || { records: [] }, { secret: ipRefSecret, now, ipKeyMap });

    return reply(200, {
      schema: 1,
      generated_at: new Date(now).toISOString(),
      window_hours: hours,
      health: health || null,
      fairuse_alerts: {
        updated_at: normalizeTimestamp(rawAlerts?.updated_at),
        total_count: sanitizedAll.length,
        window_count: windowAlerts.length,
        alerts: windowAlerts,
        recent_alerts: sanitizedAll.slice(-20).reverse(),
      },
      fairuse_state: summarizeFairuseState(rawState, ipRefSecret),
      prompt_guard_bans: banBoard,
      prompt_guard_journal: {
        available: journal.available,
        ...(journal.error ? { error: journal.error } : {}),
        decisions: journal.decisions,
        blocked_by_ip: journal.blocked_by_ip,
        rule_triggers: journal.rule_triggers,
      },
      usage_top_keys: usageTopKeys,
      exemptions: {
        exempt_ip_count: Array.isArray(config.exempt_ips) ? config.exempt_ips.length : 0,
        exempt_key_prefix_count: Array.isArray(config.exempt_key_prefixes) ? config.exempt_key_prefixes.length : 0,
      },
    });
  }

  async function handleBan(request, config) {
    if (
      typeof config.ban_token !== 'string' ||
      config.ban_token.length < MIN_TOKEN_LENGTH ||
      config.ban_token === config.audit_token
    ) {
      return reply(503, { error: 'Ban endpoint misconfigured: distinct ban_token required' });
    }

    const token = extractBearer(request);
    if (!safeTokenEqual(token, config.ban_token)) {
      return reply(401, { error: 'Unauthorized' });
    }

    const reader = request.body?.getReader();
    const chunks = [];
    let totalLen = 0;
    if (reader) {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        totalLen += value.length;
        if (totalLen > MAX_BAN_BODY_BYTES) {
          await reader.cancel();
          return reply(413, { error: 'Request too large' });
        }
        chunks.push(Buffer.from(value));
      }
    }
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return reply(400, { error: 'Invalid JSON' });
    }
    if (!body || typeof body !== 'object') return reply(400, { error: 'Invalid request body' });

    const ipRef = String(body.ip_ref || '').trim().toLowerCase();
    const alertId = String(body.alert_id || '').trim();
    const keyHashPrefix = String(body.key_hash_prefix || '').trim().toLowerCase();
    const ruleId = String(body.rule_id || 'manual-ban-multi-key-abuse').trim().slice(0, 64) || 'manual-ban-multi-key-abuse';
    const evidence = sanitizeEvidence(body.evidence || '');
    const dryRun = Boolean(body.dry_run);

    if (!/^[a-f0-9]{16}$/.test(ipRef)) {
      return reply(400, { error: 'Valid 16-hex ip_ref from /_pool/audit is required' });
    }

    const ipRefSecret = secret || config.audit_token;
    const [rawAlerts, rawState, rawBans, ipKeyMap, journalRaw] = await Promise.all([
      readJsonSafe(fairuseAlertsPath).catch(() => null),
      readJsonSafe(fairuseStatePath).catch(() => null),
      readJsonSafe(banFilePath).catch(() => null),
      readJsonSafe(keyMapPath).catch(() => null),
      readJournal(72).catch(() => ({ available: false, lines: [] })),
    ]);

    const journal = parseJournal(journalRaw, ipRefSecret);
    const ipMapEntries = collectIpMapEntries(ipKeyMap);

    // Resolve raw IP strictly from VPS-local state (never blindly trust an external raw IP)
    let resolvedRawIp = '';
    if (rawState?.persons && typeof rawState.persons === 'object') {
      for (const compound of Object.keys(rawState.persons)) {
        const pipe = compound.indexOf('|');
        const candidate = pipe >= 0 ? compound.slice(0, pipe) : compound;
        if (computeIpRef(ipRefSecret, candidate) === ipRef) {
          resolvedRawIp = candidate;
          break;
        }
      }
    }
    if (!resolvedRawIp) {
      for (const entry of ipMapEntries.values()) {
        if (computeIpRef(ipRefSecret, entry.rawIp) === ipRef) {
          resolvedRawIp = entry.rawIp;
          break;
        }
      }
    }
    if (!resolvedRawIp && journal.rawIpIndex.has(ipRef)) {
      resolvedRawIp = journal.rawIpIndex.get(ipRef);
    }
    if (!resolvedRawIp && Array.isArray(rawBans?.records)) {
      for (const rec of rawBans.records) {
        const candidate = rec?.last_ip || rec?.ban_key || '';
        if (candidate && computeIpRef(ipRefSecret, candidate) === ipRef) {
          resolvedRawIp = candidate;
          break;
        }
      }
    }

    if (!resolvedRawIp) {
      return reply(404, { error: 'Unable to resolve ip_ref against local VPS state', verified: false });
    }

    if (isPrivateOrReservedIp(resolvedRawIp)) {
      return reply(400, { error: 'Refusing to ban private or reserved IP address', verified: false });
    }

    const banKey = normalizeBanKey(resolvedRawIp);
    const lastIp = normalizeIpHost(resolvedRawIp) || resolvedRawIp;
    const maskedIp = maskIp(resolvedRawIp).masked;

    // Check exemptions (both IP and linked key prefixes)
    const exemptIpSet = new Set(
      (Array.isArray(config.exempt_ips) ? config.exempt_ips : [])
        .flatMap(ip => [String(ip || '').trim().toLowerCase(), normalizeIpHost(ip), normalizeBanKey(ip)])
        .filter(Boolean)
    );
    if (exemptIpSet.has(banKey) || exemptIpSet.has(lastIp) || exemptIpSet.has(resolvedRawIp.toLowerCase())) {
      return reply(403, { error: 'Target is protected by VPS exemption list', exempt: true });
    }

    const exemptKeyPrefixes = (Array.isArray(config.exempt_key_prefixes) ? config.exempt_key_prefixes : [])
      .map(p => String(p || '').trim().toLowerCase())
      .filter(Boolean);
    const linkedKeys = new Set();
    if (keyHashPrefix) linkedKeys.add(keyHashPrefix);
    for (const k of ipMapEntries.get(banKey)?.keys || []) linkedKeys.add(k);
    for (const k of journal.keysByBanKey.get(banKey) || []) linkedKeys.add(k);

    for (const exemptPrefix of exemptKeyPrefixes) {
      for (const candidateKey of linkedKeys) {
        if (candidateKey.startsWith(exemptPrefix) || exemptPrefix.startsWith(candidateKey)) {
          return reply(403, { error: 'Target is protected by VPS exemption list', exempt: true });
        }
      }
    }

    // VPS self-verification of corroborating evidence
    const evidenceSources = [];
    const alerts = Array.isArray(rawAlerts?.alerts) ? rawAlerts.alerts : [];
    if (alertId) {
      const matched = alerts.find(a => String(a?.id || '') === alertId);
      if (matched) {
        const alertMasked = matched.masked_ip
          ? (matched.masked_ip.includes('*') ? matched.masked_ip : maskIp(matched.masked_ip).masked)
          : maskIp(matched.ip || '').masked;
        if (alertMasked === maskedIp) {
          evidenceSources.push(`fairuse_alert:${alertId}`);
        }
      }
    }
    if (evidenceSources.length === 0) {
      const matchedAlert = alerts.find(a => {
        const alertMasked = a?.masked_ip
          ? (a.masked_ip.includes('*') ? a.masked_ip : maskIp(a.masked_ip).masked)
          : maskIp(a?.ip || '').masked;
        if (alertMasked === maskedIp) return true;
        if (keyHashPrefix && Array.isArray(a?.key_prefixes)) {
          return a.key_prefixes.some(kp => String(kp || '').toLowerCase().startsWith(keyHashPrefix));
        }
        return false;
      });
      if (matchedAlert) {
        evidenceSources.push(`fairuse_alert:${matchedAlert.id || matchedAlert.kind || 'matched'}`);
      }
    }
    const triggerCount = journal.triggersByBanKey.get(banKey) || 0;
    if (triggerCount >= 2) {
      evidenceSources.push(`prompt_guard_triggers:${triggerCount}`);
    }
    if (linkedKeys.size >= 3) {
      evidenceSources.push(`multi_key_count:${linkedKeys.size}`);
    }

    if (evidenceSources.length === 0) {
      return reply(422, {
        error: 'Insufficient VPS-side corroborating evidence for ban',
        verified: false,
        masked_ip: maskedIp,
        ip_ref: ipRef,
      });
    }

    const currentState = rawBans && typeof rawBans === 'object' ? rawBans : { version: 1, updated_at: '', records: [] };
    const records = Array.isArray(currentState.records) ? [...currentState.records] : [];
    const existingIdx = records.findIndex(r => r && (r.ban_key === banKey || r.last_ip === lastIp));
    const existing = existingIdx >= 0 ? records[existingIdx] : null;
    const alreadyBanned = Boolean(existing?.banned && existing?.permanent);

    if (dryRun) {
      return reply(200, {
        ok: true,
        dry_run: true,
        verified: true,
        masked_ip: maskedIp,
        ip_ref: ipRef,
        already_banned: alreadyBanned,
        evidence_sources: evidenceSources,
      });
    }

    const nowIso = new Date(clock()).toISOString();
    const updatedRecord = {
      ban_key: banKey,
      last_ip: lastIp,
      strikes: Math.max(Number(existing?.strikes) || 0, 3),
      first_strike_at: existing?.first_strike_at || nowIso,
      last_strike_at: nowIso,
      banned: true,
      permanent: true,
      banned_at: existing?.banned && existing?.permanent && existing?.banned_at ? existing.banned_at : nowIso,
      ban_expires_at: '0001-01-01T00:00:00Z',
      last_rule_id: ruleId,
      last_evidence: evidence || existing?.last_evidence || evidenceSources.join(', '),
      blocked_hits: Number(existing?.blocked_hits) || 0,
    };

    if (existingIdx >= 0) {
      records[existingIdx] = updatedRecord;
    } else {
      records.push(updatedRecord);
    }

    const nextState = {
      version: 1,
      updated_at: nowIso,
      records,
    };
    await atomicWriteJson(banFilePath, nextState);

    return reply(200, {
      ok: true,
      dry_run: false,
      verified: true,
      masked_ip: maskedIp,
      ip_ref: ipRef,
      already_banned: alreadyBanned,
      evidence_sources: evidenceSources,
      updated_at: nowIso,
    });
  }

  return {
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path !== '/_pool/audit' && path !== '/_pool/ban') {
        return null;
      }
      const config = await loadConfig();
      if (!config) {
        return reply(503, { error: 'Dot bridge is not configured' });
      }
      if (path === '/_pool/audit') {
        if (request.method !== 'GET') return reply(405, { error: 'Method not allowed' });
        return handleAudit(request, config);
      }
      if (request.method !== 'POST') return reply(405, { error: 'Method not allowed' });
      return handleBan(request, config);
    },
  };
}
