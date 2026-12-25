const express = require('express');
const WebSocket = require('ws');
const path = require('path');
const fs = require('fs');

const app = express();
app.use(express.json());
app.use(express.static(__dirname));

const DATA_DIR = process.env.BIOS_DATA_DIR || __dirname;
const SESSION_FILE = path.join(DATA_DIR, 'session_247.json');

let sessionState = {
    guildId: '',
    channelId: '',
    staggerMs: 800,
    autoReconnect: true,
    keepOnlineAfterClosing: true,
    presence: { enabled: true, type: 0, name: 'BIOS ERA', details: '24/7 Voice Active', url: '' },
    accounts: []
};

const activeClients = new Map();

function saveSessionToDisk() {
    try {
        const toSave = {
            guildId: sessionState.guildId || '',
            channelId: sessionState.channelId || '',
            staggerMs: Number(sessionState.staggerMs) || 800,
            autoReconnect: sessionState.autoReconnect !== false,
            keepOnlineAfterClosing: sessionState.keepOnlineAfterClosing !== false,
            presence: sessionState.presence || { enabled: true, type: 0, name: 'BIOS ERA', details: '24/7 Voice Active', url: '' },
            accounts: Array.isArray(sessionState.accounts) ? sessionState.accounts : []
        };
        fs.writeFileSync(SESSION_FILE, JSON.stringify(toSave, null, 2), 'utf8');
    } catch (_) {}
}

function loadSessionFromDisk() {
    try {
        if (!fs.existsSync(SESSION_FILE)) return;
        const raw = fs.readFileSync(SESSION_FILE, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
            sessionState = {
                guildId: String(parsed.guildId || ''),
                channelId: String(parsed.channelId || ''),
                staggerMs: Number(parsed.staggerMs) || 800,
                autoReconnect: parsed.autoReconnect !== false,
                keepOnlineAfterClosing: parsed.keepOnlineAfterClosing !== false,
                presence: parsed.presence || { enabled: true, type: 0, name: 'BIOS ERA', details: '24/7 Voice Active', url: '' },
                accounts: Array.isArray(parsed.accounts) ? parsed.accounts : []
            };
        }
    } catch (_) {}
}

function buildPresence(acc) {
    const p = sessionState.presence;
    const activities = [];
    if (p && p.enabled && p.name) {
        const act = { name: p.name, type: Number(p.type) || 0 };
        if (p.details) act.details = p.details;
        if (act.type === 1 && p.url) act.url = p.url;
        activities.push(act);
    }
    return {
        status: (acc && acc.status) || 'online',
        since: (acc && acc.status) === 'idle' ? Date.now() : 0,
        afk: (acc && acc.status) === 'idle',
        activities
    };
}

function getAccTargets(acc) {
    return {
        guildId: String((acc && acc.guildId) || '').trim() || String(sessionState.guildId || '').trim(),
        channelId: String((acc && acc.channelId) || '').trim() || String(sessionState.channelId || '').trim()
    };
}

function sendVoiceState(ws, acc) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const { guildId, channelId } = getAccTargets(acc);
    ws.send(JSON.stringify({
        op: 4,
        d: {
            guild_id: guildId || null,
            channel_id: channelId || null,
            self_mute: Boolean(acc && acc.mute),
            self_deaf: Boolean(acc && acc.deaf),
            self_video: Boolean(acc && acc.video)
        }
    }));
}

function syncStreamState(client, acc) {
    const ws = client && client.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const { guildId, channelId } = getAccTargets(acc);
    if (!guildId || !channelId) return;

    const userId = (client.resolvedUser && client.resolvedUser.id) || '0';
    const streamKey = `guild:${guildId}:${channelId}:${userId}`;

    if (acc && acc.screen) {
        client.streamKey = streamKey;
        ws.send(JSON.stringify({
            op: 18,
            d: { type: 'guild', guild_id: guildId, channel_id: channelId, preferred_region: null }
        }));
        setTimeout(() => {
            if (ws.readyState === WebSocket.OPEN && acc.screen) {
                ws.send(JSON.stringify({ op: 22, d: { stream_key: streamKey, paused: false } }));
            }
        }, 400);
    } else if (client.streamKey) {
        ws.send(JSON.stringify({
            op: 19,
            d: { stream_key: client.streamKey }
        }));
        client.streamKey = null;
    }
}

function stopAccount247(accId) {
    const client = activeClients.get(accId);
    if (!client) return;
    client.manualStop = true;
    if (client.heartbeatTimer) {
        clearInterval(client.heartbeatTimer);
        client.heartbeatTimer = null;
    }
    if (client.reconnectTimer) {
        clearTimeout(client.reconnectTimer);
        client.reconnectTimer = null;
    }
    if (client.ws) {
        try {
            if (client.ws.readyState === WebSocket.OPEN) {
                if (client.streamKey) {
                    client.ws.send(JSON.stringify({ op: 19, d: { stream_key: client.streamKey } }));
                }
                client.ws.send(JSON.stringify({ op: 4, d: { guild_id: null, channel_id: null, self_mute: false, self_deaf: false, self_video: false } }));
                client.ws.close(1000);
            } else {
                client.ws.terminate();
            }
        } catch {}
    }
    activeClients.delete(accId);
}

function scheduleReconnect247(acc, client) {
    if (!client || client.manualStop) return;
    if (sessionState.autoReconnect === false) return;
    if (client.reconnectTimer) clearTimeout(client.reconnectTimer);

    const attempts = (client.reconnectAttempts || 0) + 1;
    client.reconnectAttempts = attempts;
    const delayMs = Math.min(4000 * attempts, 16000);

    client.reconnectTimer = setTimeout(() => {
        if (!client.manualStop && sessionState.autoReconnect !== false) {
            const latestAcc = sessionState.accounts.find(a => a.id === acc.id) || acc;
            connectAccount247(latestAcc, attempts);
        }
    }, delayMs);
}

function connectAccount247(acc, reconnectAttempts = 0) {
    if (!acc || !acc.token) return;
    stopAccount247(acc.id);

    const client = {
        ws: null,
        heartbeatTimer: null,
        reconnectTimer: null,
        reconnectAttempts,
        manualStop: false,
        connected: false,
        resolvedUser: null,
        streamKey: null
    };
    activeClients.set(acc.id, client);

    const ws = new WebSocket('wss://gateway.discord.gg/?v=10&encoding=json');
    client.ws = ws;

    ws.on('message', (raw) => {
        if (client.manualStop) return;
        let payload;
        try { payload = JSON.parse(raw); } catch { return; }
        const { op, d, t } = payload;

        if (op === 10) {
            const interval = (d && d.heartbeat_interval) || 41250;
            if (client.heartbeatTimer) clearInterval(client.heartbeatTimer);
            client.heartbeatTimer = setInterval(() => {
                if (!client.manualStop && ws.readyState === WebSocket.OPEN) {
                    try {
                        ws.send(JSON.stringify({ op: 1, d: null }));
                    } catch {}
                }
            }, interval);

            try {
                ws.send(JSON.stringify({ op: 1, d: null }));
                ws.send(JSON.stringify({
                    op: 2,
                    d: {
                        token: acc.token,
                        capabilities: 16381,
                        properties: { os: 'Linux', browser: 'Chrome', device: '' },
                        presence: buildPresence(acc),
                        compress: false
                    }
                }));
            } catch {}
        }

        if (op === 9) {
            const resumable = Boolean(d);
            setTimeout(() => {
                if (!client.manualStop && sessionState.autoReconnect !== false) {
                    const latestAcc = sessionState.accounts.find(a => a.id === acc.id) || acc;
                    connectAccount247(latestAcc, reconnectAttempts + 1);
                }
            }, resumable ? 1500 : 3500);
        }

        if (op === 0 && t === 'READY' && d && d.user) {
            client.connected = true;
            client.reconnectAttempts = 0;
            client.resolvedUser = {
                id: d.user.id,
                username: d.user.username,
                global_name: d.user.global_name || d.user.username
            };
            sendVoiceState(ws, acc);
        }

        if (op === 0 && t === 'VOICE_STATE_UPDATE' && client.resolvedUser && d && d.user_id === client.resolvedUser.id) {
            const { channelId } = getAccTargets(acc);
            if (channelId && d.channel_id === channelId && acc.screen) {
                syncStreamState(client, acc);
            }
        }
    });

    ws.on('close', (code) => {
        if (client.heartbeatTimer) {
            clearInterval(client.heartbeatTimer);
            client.heartbeatTimer = null;
        }
        client.connected = false;
        client.streamKey = null;
        if (!client.manualStop && code !== 4004) {
            scheduleReconnect247(acc, client);
        }
    });

    ws.on('error', () => {
        if (!client.manualStop && sessionState.autoReconnect !== false) {
            scheduleReconnect247(acc, client);
        }
    });
}

function startOrSyncSession(action = 'start', body = {}) {
    const {
        guildId,
        channelId,
        staggerMs,
        autoReconnect,
        keepOnlineAfterClosing,
        presence,
        accounts
    } = body;

    if (action === 'stop') {
        for (const accId of activeClients.keys()) stopAccount247(accId);
        sessionState.accounts = [];
        saveSessionToDisk();
        return { ok: true, status: 'stopped' };
    }

    const normalizedAccounts = Array.isArray(accounts)
        ? accounts
            .filter(acc => acc && String(acc.token || '').trim().length > 0)
            .map(acc => ({
                ...acc,
                token: String(acc.token || '').trim(),
                guildId: String(acc.guildId || '').trim(),
                channelId: String(acc.channelId || '').trim(),
                mute: Boolean(acc.mute),
                deaf: Boolean(acc.deaf),
                video: Boolean(acc.video),
                screen: Boolean(acc.screen)
            }))
        : sessionState.accounts;

    sessionState = {
        guildId: guildId !== undefined ? String(guildId || '').trim() : sessionState.guildId,
        channelId: channelId !== undefined ? String(channelId || '').trim() : sessionState.channelId,
        staggerMs: staggerMs !== undefined ? (Number(staggerMs) || 800) : sessionState.staggerMs,
        autoReconnect: autoReconnect !== undefined ? Boolean(autoReconnect) : sessionState.autoReconnect,
        keepOnlineAfterClosing: keepOnlineAfterClosing !== undefined ? Boolean(keepOnlineAfterClosing) : sessionState.keepOnlineAfterClosing,
        presence: presence !== undefined ? presence : sessionState.presence,
        accounts: normalizedAccounts
    };

    if (sessionState.keepOnlineAfterClosing !== false) {
        saveSessionToDisk();
    }

    const incomingIds = new Set(normalizedAccounts.map(a => a.id));
    for (const existingId of activeClients.keys()) {
        if (!incomingIds.has(existingId)) stopAccount247(existingId);
    }

    normalizedAccounts.forEach((acc, idx) => {
        const existing = activeClients.get(acc.id);
        if (action === 'update' && existing && existing.ws && existing.ws.readyState === WebSocket.OPEN) {
            try {
                existing.ws.send(JSON.stringify({ op: 3, d: buildPresence(acc) }));
            } catch {}
            sendVoiceState(existing.ws, acc);
            syncStreamState(existing, acc);
        } else {
            setTimeout(() => {
                const current = sessionState.accounts.find(a => a.id === acc.id) || acc;
                connectAccount247(current);
            }, idx * (sessionState.staggerMs || 800));
        }
    });

    return { ok: true, status: 'running', count: normalizedAccounts.length };
}

app.get('/api/status', (req, res) => {
    const accountsWithStatus = sessionState.accounts.map(acc => {
        const c = activeClients.get(acc.id);
        return {
            ...acc,
            guildId: acc.guildId || '',
            channelId: acc.channelId || '',
            connected: Boolean(c && c.connected),
            resolvedUser: c ? c.resolvedUser : null
        };
    });
    res.json({
        guildId: sessionState.guildId,
        channelId: sessionState.channelId,
        autoReconnect: sessionState.autoReconnect !== false,
        keepOnlineAfterClosing: sessionState.keepOnlineAfterClosing !== false,
        anyConnected: accountsWithStatus.some(a => a.connected),
        accounts: accountsWithStatus
    });
});

app.post('/api/session', (req, res) => {
    const body = req.body || {};
    const result = startOrSyncSession(body.action || 'start', body);
    res.json(result);
});

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
    console.log(`BIOS ERA 24/7 Server running on port ${PORT}`);
    loadSessionFromDisk();
    if (sessionState.keepOnlineAfterClosing !== false && Array.isArray(sessionState.accounts) && sessionState.accounts.length > 0) {
        console.log(`Resuming 24/7 session for ${sessionState.accounts.length} account(s)...`);
        sessionState.accounts.forEach((acc, idx) => {
            setTimeout(() => connectAccount247(acc), idx * (sessionState.staggerMs || 800));
        });
    }
});
