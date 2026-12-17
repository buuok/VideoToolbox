'use strict';
/**
 * 极简零依赖本地 Chrome DevTools Protocol (CDP) 客户端
 * 仅连接 127.0.0.1 上本软件临时启动的独立浏览器窗口，用于自动检测登录完成并导出 Cookie。
 */
const http = require('http');
const net = require('net');
const crypto = require('crypto');

function httpGetJson(url, timeoutMs = 2500) {
    return new Promise((resolve, reject) => {
        const req = http.get(url, { timeout: timeoutMs }, res => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', c => { body += c; });
            res.on('end', () => {
                if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
                try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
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
        const u = new URL(wsUrl);
        if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') {
            return reject(new Error('仅允许连接本机环回地址的 CDP'));
        }
        const key = crypto.randomBytes(16).toString('base64');
        const socket = net.connect({ host: '127.0.0.1', port: Number(u.port) });
        let settled = false;
        let upgraded = false;
        let buf = Buffer.alloc(0);
        let fragChunks = [];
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
                    payloadLen = Number(buf.readBigUInt64BE(2));
                    offset = 10;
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
                    fragChunks.push(Buffer.from(payload));
                    if (fin && fragOpcode === 0x1) {
                        handleMessage(Buffer.concat(fragChunks).toString('utf8'));
                        fragChunks = [];
                        fragOpcode = 0;
                    }
                } else if (opcode === 0x1) {
                    if (fin) handleMessage(payload.toString('utf8'));
                    else { fragOpcode = 0x1; fragChunks = [Buffer.from(payload)]; }
                }
            }
        }

        socket.on('connect', () => {
            const pathAndQuery = (u.pathname || '/') + (u.search || '');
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
