'use strict';
/**
 * 极简零依赖本地 Chrome DevTools Protocol (CDP) 客户端
 * 仅连接 127.0.0.1 上本软件临时启动的独立浏览器窗口，用于自动检测登录完成并导出 Cookie。
 */
const http = require('http');
const net = require('net');
const crypto = require('crypto');

const MAX_CDP_HTTP_BYTES = 1024 * 1024;
const MAX_CDP_WS_FRAME_BYTES = 16 * 1024 * 1024;

function assertStrictLoopbackEndpoint(rawUrl, expectedProtocol) {
    const rawStr = String(rawUrl || '');
    if (!rawStr || /[\r\n\0\t\s]/.test(rawStr)) {
        throw new Error('拒绝包含非法字符的 CDP 地址');
    }
    let u;
    try { u = new URL(rawStr); } catch {
        throw new Error('无效的本地 CDP 地址');
    }
    if (u.protocol !== expectedProtocol || u.hostname !== '127.0.0.1') {
        throw new Error('仅允许连接本机 127.0.0.1 环回地址的 CDP');
    }
    if (u.username || u.password) {
        throw new Error('拒绝包含认证凭据的 CDP 地址');
    }
    const p = Number(u.port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
        throw new Error('无效的本地 CDP 端口');
    }
    const pathAndQuery = (u.pathname || '/') + (u.search || '');
    if (/[\r\n\0\s]/.test(pathAndQuery)) {
        throw new Error('拒绝包含非法字符的 CDP 路径');
    }
    return { u, port: p, pathAndQuery };
}

function httpGetJson(url, timeoutMs = 2500) {
    return new Promise((resolve, reject) => {
        let parsed;
        try { parsed = assertStrictLoopbackEndpoint(url, 'http:'); } catch (err) { return reject(err); }
        const req = http.get({
            hostname: '127.0.0.1',
            port: parsed.port,
            path: parsed.pathAndQuery,
            timeout: timeoutMs,
        }, res => {
            const chunks = [];
            let total = 0;
            res.on('data', c => {
                total += c.length;
                if (total > MAX_CDP_HTTP_BYTES) {
                    req.destroy();
                    reject(new Error('CDP HTTP 响应体超过安全上限'));
                    return;
                }
                chunks.push(c);
            });
            res.on('end', () => {
                if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
                try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(e); }
            });
        });
        req.on('timeout', () => { req.destroy(); reject(new Error('CDP HTTP timeout')); });
        req.on('error', reject);
    });
}

function encodeWsFrame(opcode, payloadBuf) {
    const len = payloadBuf.length;
    const mask = crypto.randomBytes(4);
    let headerLen = 2;
    if (len >= 65536) headerLen = 10;
    else if (len >= 126) headerLen = 4;
    const frame = Buffer.alloc(headerLen + 4 + len);
    frame[0] = 0x80 | (opcode & 0x0f);
    if (len < 126) {
        frame[1] = 0x80 | len;
    } else if (len < 65536) {
        frame[1] = 0x80 | 126;
        frame.writeUInt16BE(len, 2);
    } else {
        frame[1] = 0x80 | 127;
        frame.writeBigUInt64BE(BigInt(len), 2);
    }
    mask.copy(frame, headerLen);
    for (let i = 0; i < len; i++) {
        frame[headerLen + 4 + i] = payloadBuf[i] ^ mask[i & 3];
    }
    return frame;
}

function connectWs(wsUrl, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
        let endpoint;
        try { endpoint = assertStrictLoopbackEndpoint(wsUrl, 'ws:'); } catch (err) { return reject(err); }
        const { u, port, pathAndQuery } = endpoint;
        const key = crypto.randomBytes(16).toString('base64');
        const socket = net.connect({ host: '127.0.0.1', port });
        let settled = false;
        let upgraded = false;
        let buf = Buffer.alloc(0);
        let fragChunks = [];
        let fragBytes = 0;
        let fragOpcode = 0;
        let nextId = 1;
        const pending = new Map();

        const fail = err => {
            if (!settled) { settled = true; reject(err); }
            for (const p of pending.values()) { clearTimeout(p.timer); p.reject(err); }
            pending.clear();
        };

        const timer = setTimeout(() => {
            socket.destroy();
            fail(new Error('CDP WebSocket 连接超时'));
        }, timeoutMs);

        const client = {
            send(method, params = {}, cmdTimeout = 10000) {
                return new Promise((res, rej) => {
                    if (socket.destroyed) return rej(new Error('CDP 连接已关闭'));
                    const id = nextId++;
                    const t = setTimeout(() => {
                        pending.delete(id);
                        rej(new Error(`CDP 调用超时: ${method}`));
                    }, cmdTimeout);
                    pending.set(id, { resolve: res, reject: rej, timer: t });
                    const payload = Buffer.from(JSON.stringify({ id, method, params }), 'utf8');
                    socket.write(encodeWsFrame(0x1, payload));
                });
            },
            close() {
                try { socket.write(encodeWsFrame(0x8, Buffer.alloc(0))); } catch { }
                try { socket.end(); } catch { }
            },
        };

        function handleMessage(text) {
            let msg;
            try { msg = JSON.parse(text); } catch { return; }
            if (msg.id && pending.has(msg.id)) {
                const p = pending.get(msg.id);
                pending.delete(msg.id);
                clearTimeout(p.timer);
                if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
                else p.resolve(msg.result || {});
            }
        }

        function drainFrames() {
            while (buf.length >= 2) {
                const fin = (buf[0] & 0x80) !== 0;
                const opcode = buf[0] & 0x0f;
                const masked = (buf[1] & 0x80) !== 0;
                let payloadLen = buf[1] & 0x7f;
                let offset = 2;
                if (payloadLen === 126) {
                    if (buf.length < 4) return;
                    payloadLen = buf.readUInt16BE(2);
                    offset = 4;
                } else if (payloadLen === 127) {
                    if (buf.length < 10) return;
                    const bigLen = buf.readBigUInt64BE(2);
                    if (bigLen > BigInt(MAX_CDP_WS_FRAME_BYTES)) {
                        socket.destroy();
                        fail(new Error('CDP WebSocket 帧长度超过安全上限'));
                        return;
                    }
                    payloadLen = Number(bigLen);
                    offset = 10;
                }
                if (payloadLen > MAX_CDP_WS_FRAME_BYTES) {
                    socket.destroy();
                    fail(new Error('CDP WebSocket 帧长度超过安全上限'));
                    return;
                }
                const maskLen = masked ? 4 : 0;
                if (buf.length < offset + maskLen + payloadLen) return;
                let payload = buf.subarray(offset + maskLen, offset + maskLen + payloadLen);
                if (masked) {
                    const maskKey = buf.subarray(offset, offset + 4);
                    const unmasked = Buffer.alloc(payloadLen);
                    for (let i = 0; i < payloadLen; i++) unmasked[i] = payload[i] ^ maskKey[i & 3];
                    payload = unmasked;
                }
                buf = buf.subarray(offset + maskLen + payloadLen);

                if (opcode === 0x8) { // close
                    socket.end();
                    return;
                }
                if (opcode === 0x9) { // ping -> pong
                    try { socket.write(encodeWsFrame(0xA, payload)); } catch { }
                    continue;
                }
                if (opcode === 0xA) continue; // pong
                if (opcode === 0x0) {
                    fragBytes += payload.length;
                    if (fragBytes > MAX_CDP_WS_FRAME_BYTES) {
                        socket.destroy();
                        fail(new Error('CDP WebSocket 分片消息超过安全上限'));
                        return;
                    }
                    fragChunks.push(Buffer.from(payload));
                    if (fin && fragOpcode === 0x1) {
                        handleMessage(Buffer.concat(fragChunks).toString('utf8'));
                        fragChunks = [];
                        fragBytes = 0;
                        fragOpcode = 0;
                    }
                } else if (opcode === 0x1) {
                    if (fin) handleMessage(payload.toString('utf8'));
                    else { fragOpcode = 0x1; fragChunks = [Buffer.from(payload)]; fragBytes = payload.length; }
                }
            }
        }

        socket.on('connect', () => {
            const req = [
                `GET ${pathAndQuery} HTTP/1.1`,
                `Host: ${u.host}`,
                'Upgrade: websocket',
                'Connection: Upgrade',
                `Sec-WebSocket-Key: ${key}`,
                'Sec-WebSocket-Version: 13',
                '', '',
            ].join('\r\n');
            socket.write(req);
        });

        const expectedAccept = crypto
            .createHash('sha1')
            .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
            .digest('base64');

        socket.on('data', chunk => {
            if (buf.length + chunk.length > MAX_CDP_WS_FRAME_BYTES + 16384) {
                clearTimeout(timer);
                socket.destroy();
                return fail(new Error('CDP WebSocket 缓冲区超过安全上限'));
            }
            buf = Buffer.concat([buf, chunk]);
            if (!upgraded) {
                const idx = buf.indexOf('\r\n\r\n');
                if (idx === -1) {
                    if (buf.length > 16384) {
                        clearTimeout(timer);
                        socket.destroy();
                        return fail(new Error('CDP WebSocket 握手响应头过大'));
                    }
                    return;
                }
                const head = buf.subarray(0, idx).toString('utf8');
                buf = buf.subarray(idx + 4);
                const acceptMatch = head.match(/^sec-websocket-accept:\s*([^\r\n]+)$/im);
                if (!/^HTTP\/1\.1 101\b/i.test(head) || !acceptMatch || acceptMatch[1].trim() !== expectedAccept) {
                    clearTimeout(timer);
                    socket.destroy();
                    return fail(new Error('CDP WebSocket 握手校验失败'));
                }
                upgraded = true;
                clearTimeout(timer);
                if (!settled) { settled = true; resolve(client); }
            }
            drainFrames();
        });

        socket.on('error', err => { clearTimeout(timer); fail(err); });
        socket.on('close', () => { clearTimeout(timer); fail(new Error('CDP 连接已关闭')); });
    });
}

function getFreeLoopbackPort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.unref();
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const { port } = srv.address();
            srv.close(() => resolve(port));
        });
    });
}

module.exports = { httpGetJson, connectWs, getFreeLoopbackPort, encodeWsFrame };
