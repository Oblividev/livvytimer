const WebSocket = require('ws');
const https = require('https');
const {
  ensureAccessToken,
  refreshAccessToken,
  getAccessToken,
  stopTwitchAuth,
} = require('./twitch-auth');

let ws = null;
let reconnectTimeout = null;
let keepaliveTimeout = null;
let sessionId = null;

// Twitch reuses the message ID on retries. Keep recent IDs across reconnects.
const recentCheerIds = new Set();
const MAX_RECENT_CHEER_IDS = 1000;

function isTrustedTwitchReconnectUrl(value) {
  try {
    const parsed = new URL(value);
    const allowedHosts = new Set(['eventsub.wss.twitch.tv']);

    if (parsed.protocol !== 'wss:') return false;
    if (!allowedHosts.has(parsed.hostname)) return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.search || parsed.hash) return false;
    if (parsed.pathname !== '/ws') return false;

    return true;
  } catch {
    return false;
  }
}

function isAllowedReconnectUrl(value) {
  try {
    const parsed = new URL(value);
    const allowedHosts = new Set(['eventsub.wss.twitch.tv']);
    const isAllowedProtocol = parsed.protocol === 'wss:';
    const isAllowedHost = allowedHosts.has(parsed.hostname);
    const isAllowedPort = parsed.port === '' || parsed.port === '443';
    return isAllowedProtocol && isAllowedHost && isAllowedPort;
  } catch {
    return false;
  }
}

const TWITCH_WSS_URL = 'wss://eventsub.wss.twitch.tv/ws';

// ── Twitch API helper ─────────────────────────────────────────
function twitchApiRequest(method, path, body, accessToken, clientId) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: 'api.twitch.tv',
      path,
      method,
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Client-Id': clientId,
        'Content-Type': 'application/json',
      },
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, data: JSON.parse(data || '{}') });
        } catch {
          resolve({ status: res.statusCode, data: {} });
        }
      });
    });

    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

// ── Subscribe to EventSub topics ──────────────────────────────
async function subscribeToEvents(sessionId, clientId, broadcasterId) {
  let accessToken = getAccessToken();
  const topics = [
    {
      type: 'channel.subscribe',
      version: '1',
      condition: { broadcaster_user_id: broadcasterId },
    },
    {
      type: 'channel.subscription.message',
      version: '1',
      condition: { broadcaster_user_id: broadcasterId },
    },
    {
      type: 'channel.subscription.gift',
      version: '1',
      condition: { broadcaster_user_id: broadcasterId },
    },
    {
      type: 'channel.cheer',
      version: '1',
      condition: { broadcaster_user_id: broadcasterId },
    },
  ];

  for (const topic of topics) {
    try {
      const result = await twitchApiRequest(
        'POST',
        '/helix/eventsub/subscriptions',
        {
          type: topic.type,
          version: topic.version,
          condition: topic.condition,
          transport: {
            method: 'websocket',
            session_id: sessionId,
          },
        },
        accessToken,
        clientId
      );

      if (result.status === 202) {
        console.log(`[Twitch] Subscribed to ${topic.type}`);
      } else if (result.status === 401) {
        console.log('[Twitch] Subscription unauthorized — refreshing token and retrying...');
        try {
          await refreshAccessToken({ reason: '401 on subscribe' });
          accessToken = getAccessToken();
          const retry = await twitchApiRequest(
            'POST',
            '/helix/eventsub/subscriptions',
            {
              type: topic.type,
              version: topic.version,
              condition: topic.condition,
              transport: {
                method: 'websocket',
                session_id: sessionId,
              },
            },
            accessToken,
            clientId
          );
          if (retry.status === 202) {
            console.log(`[Twitch] Subscribed to ${topic.type} (after refresh)`);
          } else {
            console.error(`[Twitch] Failed to subscribe to ${topic.type}:`, retry.status, JSON.stringify(retry.data));
          }
        } catch (err) {
          console.error(`[Twitch] Token refresh failed for ${topic.type}:`, err.message);
        }
      } else {
        console.error(`[Twitch] Failed to subscribe to ${topic.type}:`, result.status, JSON.stringify(result.data));
      }
    } catch (err) {
      console.error(`[Twitch] Error subscribing to ${topic.type}:`, err.message);
    }
  }
}

function resolveTier(eventData) {
  return eventData.tier ?? eventData.sub_tier;
}

// Twitch sends tier as "1000"|"2000"|"3000" (string) or 1000|2000|3000 (number)
function subTierLevel(tier) {
  const n = Number(tier);
  if (n === 2 || n === 2000) return 2;
  if (n === 3 || n === 3000) return 3;
  return 1;
}

function minutesForSubTier(config, tier) {
  const tierLevel = subTierLevel(tier);
  if (tierLevel === 2) return config.tier2SubMinutes;
  if (tierLevel === 3) return config.tier3SubMinutes;
  return config.tier1SubMinutes;
}

function applySubTime(config, timer, eventData, source, logLabel) {
  if (eventData.is_gift) {
    console.log(`[Twitch] Skipping gift recipient ${logLabel} (${eventData.user_name || 'Anonymous'})`);
    return;
  }

  const adjustment = timer.getTimeAdjustment();
  const tier = resolveTier(eventData);
  const tierLevel = subTierLevel(tier);
  const duration = Math.max(1, eventData.duration_months || 1);
  const minutes = minutesForSubTier(config, tier) * duration;

  const adjustedMinutes = minutes * adjustment;
  const adjustedMs = Math.round(adjustedMinutes * 60 * 1000);
  const userName = eventData.user_name || 'Anonymous';
  const months = eventData.cumulative_months != null ? `, ${eventData.cumulative_months} months` : '';
  const durationLabel = duration > 1 ? ` x${duration} months` : '';

  timer.addTime(
    adjustedMs,
    source,
    `${userName} (Tier ${tierLevel}${months}${durationLabel})${adjustment !== 1.0 ? ` [${adjustment.toFixed(2)}x]` : ''}`,
    true
  );
  console.log(`[Twitch] ${logLabel} from ${userName} (Tier ${tierLevel}${durationLabel}) → +${adjustedMinutes.toFixed(1)}min (${adjustment.toFixed(2)}x)`);
}

// ── Process incoming events ───────────────────────────────────
function handleEvent(state, timer, eventType, eventData, messageId) {
  const config = state.config;

  switch (eventType) {
    case 'channel.subscribe': {
      applySubTime(config, timer, eventData, 'Subscription', 'Sub');
      break;
    }

    case 'channel.subscription.message': {
      applySubTime(config, timer, eventData, 'Resub', 'Resub');
      break;
    }

    case 'channel.subscription.gift': {
      const adjustment = timer.getTimeAdjustment ? timer.getTimeAdjustment() : 1.0;
      const total = eventData.total || 1;
      const userName = eventData.user_name || 'Anonymous';
      const tier = resolveTier(eventData);
      const tierLevel = subTierLevel(tier);
      const minutesPerSub = tier != null ? minutesForSubTier(config, tier) : config.giftedSubMinutes;
      const minutes = minutesPerSub * total;

      const adjustedMinutes = minutes * adjustment;
      const adjustedMs = Math.round(adjustedMinutes * 60 * 1000);

      timer.addTime(
        adjustedMs,
        'Gifted Subs',
        `${userName} gifted ${total} Tier ${tierLevel} sub${total > 1 ? 's' : ''}${adjustment !== 1.0 ? ` [${adjustment.toFixed(2)}x]` : ''}`,
        true
      );
      console.log(`[Twitch] ${userName} gifted ${total} Tier ${tierLevel} subs → +${adjustedMinutes.toFixed(1)}min (${adjustment.toFixed(2)}x)`);
      break;
    }

    case 'channel.cheer': {
      const bits = Number(eventData.bits);
      const rate = Number(config.bitsPerMinute);
      if (bits <= 0 || rate <= 0) break;

      // Cheers always use the configured bits per minute, regardless of target progress.
      const ms = Math.round(bits * 60_000 / rate);
      if (!Number.isFinite(ms) || ms <= 0) break;

      if (messageId) {
        if (recentCheerIds.has(messageId)) break;
        recentCheerIds.add(messageId);
        if (recentCheerIds.size > MAX_RECENT_CHEER_IDS) {
          recentCheerIds.delete(recentCheerIds.values().next().value);
        }
      }

      const detail = `${eventData.user_name || 'Anonymous'} cheered ${bits} bits`;
      const entry = timer.addTime(ms, 'Bits', detail, true);
      if (entry) console.log(`[Twitch] ${detail} → +${entry.ms / 1000}s`);
      break;
    }

    default:
      console.log(`[Twitch] Unhandled event type: ${eventType}`);
  }
}

// ── WebSocket connection ──────────────────────────────────────
async function connectTwitch(state, timer, setStatus) {
  const clientId = (process.env.TWITCH_CLIENT_ID || '').trim();
  const broadcasterId = (process.env.TWITCH_BROADCASTER_ID || '').trim();

  if (!clientId || !broadcasterId) {
    console.log('[Twitch] Missing credentials. Skipping Twitch connection.');
    console.log('[Twitch] Set TWITCH_CLIENT_ID and TWITCH_BROADCASTER_ID in .env');
    setStatus('twitch', 'not_configured');
    return;
  }

  const tokenReady = await ensureAccessToken();
  if (!tokenReady) {
    console.log('[Twitch] No valid Twitch token. Set TWITCH_ACCESS_TOKEN and/or TWITCH_REFRESH_TOKEN.');
    setStatus('twitch', 'not_configured');
    return;
  }

  setStatus('twitch', 'connecting');
  console.log('[Twitch] Connecting to EventSub WebSocket...');

  ws = new WebSocket(TWITCH_WSS_URL);

  ws.on('open', () => {
    console.log('[Twitch] WebSocket connected, waiting for welcome...');
  });

  ws.on('message', async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    const messageType = msg.metadata?.message_type;

    switch (messageType) {
      case 'session_welcome': {
        sessionId = msg.payload.session.id;
        const keepaliveSeconds = msg.payload.session.keepalive_timeout_seconds || 10;
        console.log(`[Twitch] Session welcome. ID: ${sessionId}, Keepalive: ${keepaliveSeconds}s`);
        setStatus('twitch', 'connected');

        // Reset keepalive watcher
        resetKeepalive(keepaliveSeconds, state, timer, setStatus);

        // Subscribe to events
        await subscribeToEvents(sessionId, clientId, broadcasterId);
        break;
      }

      case 'session_keepalive': {
        // Reset keepalive timer
        const keepaliveSeconds = msg.payload?.session?.keepalive_timeout_seconds || 10;
        resetKeepalive(keepaliveSeconds, state, timer, setStatus);
        break;
      }

      case 'notification': {
        const eventType = msg.metadata.subscription_type;
        const eventData = msg.payload.event;
        handleEvent(state, timer, eventType, eventData, msg.metadata.message_id);

        // Reset keepalive on notifications too
        resetKeepalive(10, state, timer, setStatus);
        break;
      }

      case 'session_reconnect': {
        const newUrl = msg.payload.session.reconnect_url;
        console.log('[Twitch] Reconnect requested. New URL:', newUrl);
        if (!isAllowedReconnectUrl(newUrl) || !isTrustedTwitchReconnectUrl(newUrl)) {
          console.warn('[Twitch] Ignoring reconnect with untrusted URL:', newUrl);
          break;
        }

        let parsedReconnectUrl;
        try {
          parsedReconnectUrl = new URL(newUrl);
        } catch {
          console.warn('[Twitch] Ignoring reconnect with invalid URL:', newUrl);
          break;
        }

        if (
          parsedReconnectUrl.protocol !== 'wss:' ||
          parsedReconnectUrl.hostname !== 'eventsub.wss.twitch.tv' ||
          parsedReconnectUrl.username ||
          parsedReconnectUrl.password
        ) {
          console.warn('[Twitch] Ignoring reconnect with disallowed URL:', newUrl);
          break;
        }

        const safeReconnectUrl = parsedReconnectUrl.toString();

        // Connect to new URL before closing old one
        const oldWs = ws;
        ws = new WebSocket(safeReconnectUrl);
        ws.on('open', () => {
          oldWs.close();
        });
        setupWsListeners(state, timer, setStatus);
        break;
      }

      case 'revocation': {
        console.log('[Twitch] Subscription revoked:', msg.payload.subscription?.type);
        break;
      }
    }
  });

  ws.on('close', (code, reason) => {
    console.log(`[Twitch] WebSocket closed. Code: ${code}, Reason: ${reason || 'none'}`);
    setStatus('twitch', 'disconnected');
    sessionId = null;

    // Auto-reconnect after 5 seconds (unless intentionally closed)
    if (code !== 1000) {
      console.log('[Twitch] Reconnecting in 5 seconds...');
      reconnectTimeout = setTimeout(() => {
        connectTwitch(state, timer, setStatus);
      }, 5000);
    }
  });

  ws.on('error', (err) => {
    console.error('[Twitch] WebSocket error:', err.message);
    setStatus('twitch', 'error');
  });
}

function resetKeepalive(seconds, state, timer, setStatus) {
  if (keepaliveTimeout) clearTimeout(keepaliveTimeout);
  // If no message within keepalive + buffer, consider disconnected
  keepaliveTimeout = setTimeout(() => {
    console.log('[Twitch] Keepalive timeout. Reconnecting...');
    if (ws) ws.close();
    connectTwitch(state, timer, setStatus);
  }, (seconds + 5) * 1000);
}

function disconnectTwitch() {
  stopTwitchAuth();
  if (reconnectTimeout) clearTimeout(reconnectTimeout);
  if (keepaliveTimeout) clearTimeout(keepaliveTimeout);
  if (ws) {
    ws.close(1000, 'Shutting down');
    ws = null;
  }
  sessionId = null;
}

module.exports = { connectTwitch, disconnectTwitch, handleEvent };
