'use strict';
/**
 * 轻量本地环回 HTTP → SOCKS5 代理桥（零第三方依赖）
 * - 让不原生支持 SOCKS5 的 aria2c 16 线程加速在 SOCKS5 VPN 下也能满血运行
 * - 严格仅监听 127.0.0.1 临时随机端口（绝不暴露局域网、不占用 9333）
 * - 使用 SOCKS5 ATYP=0x03（域名远端解析），与 socks5h 一致防 DNS 污染
 * - 支持无认证与用户名/密码认证（RFC 1929），任务结束后自动关闭释放
 */
const http = require('http');
const net = require('net');
const crypto = require('crypto');

function parseSocks5Url(raw) {
    try {
        const u = new URL(String(raw || '').trim());
        if (!/^socks5h?:$/i.test(u.protocol)) return null;
        const port = parseInt(u.port, 10);
        if (!u.hostname || !port || port <= 0 || port > 65535) return null;
        return {
            host: u.hostname,
            port,
            username: u.username ? decodeURIComponent(u.username) : '',
            password: u.password ? decodeURIComponent(u.password) : '',
        };
    } catch {
        return null;
    }
}

function readExact(socket, minBytes, getBuf, setBuf, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
        if (getBuf().length >= minBytes) return resolve();
        let done = false;
        const finish = err => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            socket.off('data', onData);
            socket.off('error', onErr);
            socket.off('close', onClose);
            if (err) reject(err);
            else resolve();
        };
        const timer = setTimeout(() => finish(new Error('SOCKS5 握手超时')), timeoutMs);
        const onData = chunk => {
            setBuf(Buffer.concat([getBuf(), chunk]));
            if (getBuf().length >= minBytes) finish();
        };
        const onErr = err => finish(err);
        const onClose = () => finish(new Error('SOCKS5 代理连接提前关闭'));
        socket.on('data', onData);
        socket.once('error', onErr);
        socket.once('close', onClose);
    });
}

async function openSocks5Tunnel(socksCfg, targetHost, targetPort) {
    const sock = net.connect({ host: socksCfg.host, port: socksCfg.port });
    sock.setNoDelay(true);
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('连接本地 SOCKS5 代理超时')), 12000);
        sock.once('connect', () => { clearTimeout(timer); resolve(); });
        sock.once('error', err => { clearTimeout(timer); reject(err); });
    });

    let buf = Buffer.alloc(0);
    const getBuf = () => buf;
    const setBuf = b => { buf = b; };
    const consume = n => {
        const out = buf.subarray(0, n);
        buf = buf.subarray(n);
        return out;
    };

    try {
        const hasAuth = !!(socksCfg.username || socksCfg.password);
        const greeting = hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
        sock.write(greeting);
        await readExact(sock, 2, getBuf, setBuf);
        const [ver, method] = consume(2);
        if (ver !== 0x05 || method === 0xff) throw new Error('SOCKS5 认证协商失败');

        if (method === 0x02) {
            const uBuf = Buffer.from(socksCfg.username, 'utf8').subarray(0, 255);
            const pBuf = Buffer.from(socksCfg.password, 'utf8').subarray(0, 255);
            const authReq = Buffer.concat([Buffer.from([0x01, uBuf.length]), uBuf, Buffer.from([pBuf.length]), pBuf]);
            sock.write(authReq);
            await readExact(sock, 2, getBuf, setBuf);
            const [, status] = consume(2);
            if (status !== 0x00) throw new Error('SOCKS5 账号密码认证失败');
        }

        const hostBuf = Buffer.from(String(targetHost), 'utf8');
        if (hostBuf.length === 0 || hostBuf.length > 255) throw new Error('目标主机名无效');
        const portBuf = Buffer.alloc(2);
        portBuf.writeUInt16BE(targetPort, 0);
        sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, portBuf]));

        await readExact(sock, 4, getBuf, setBuf);
        const head = consume(4);
        if (head[0] !== 0x05 || head[1] !== 0x00) throw new Error(`SOCKS5 CONNECT 失败 (code ${head[1]})`);
        const atyp = head[3];
        if (atyp === 0x01) {
            await readExact(sock, 6, getBuf, setBuf);
            consume(6);
        } else if (atyp === 0x03) {
            await readExact(sock, 1, getBuf, setBuf);
            const len = consume(1)[0];
            await readExact(sock, len + 2, getBuf, setBuf);
            consume(len + 2);
        } else if (atyp === 0x04) {
            await readExact(sock, 18, getBuf, setBuf);
            consume(18);
        } else {
            throw new Error(`不支持的 SOCKS5 地址类型 (${atyp})`);
        }
        return { socket: sock, leftover: buf };
    } catch (err) {
        try { sock.destroy(); } catch { }
        throw err;
    }
}

function parseAuthority(raw, defaultPort = 443) {
    const s = String(raw || '').trim();
    const m = s.match(/^\[([^\]]+)\](?::(\d+))?$/) || s.match(/^([^:]+)(?::(\d+))?$/);
    if (!m) return null;
    const host = m[1];
    const port = m[2] ? parseInt(m[2], 10) : defaultPort;
    if (!host || !port || port <= 0 || port > 65535) return null;
    return { host, port };
}

function createSocksHttpBridge(socksUrl, options = {}) {
    const socksCfg = parseSocks5Url(socksUrl);
    if (!socksCfg) return Promise.reject(new Error('无效的 SOCKS5 代理地址'));

    const requireAuth = options?.requireAuth !== false;
    const authToken = requireAuth ? crypto.randomBytes(24).toString('hex') : '';
    const expectedAuthHeader = requireAuth ? `Basic ${Buffer.from(`vk:${authToken}`).toString('base64')}` : '';
    const expectedAuthBuf = requireAuth ? Buffer.from(expectedAuthHeader, 'utf8') : null;
    const isAuthorized = (req) => {
        if (!requireAuth) return true;
        const provided = String(req?.headers?.['proxy-authorization'] || '');
        const providedBuf = Buffer.from(provided, 'utf8');
        if (providedBuf.length !== expectedAuthBuf.length) return false;
        return crypto.timingSafeEqual(providedBuf, expectedAuthBuf);
    };
    const stripCrlf = (s) => String(s || '').replace(/[\r\n\0]+/g, '');
    const isBlockedHost = (host) => {
        if (options?.allowPrivateTargets === true) return false;
        try { return require('./instagramEmbed').isPrivateOrLoopbackHost(host); } catch { return false; }
    };

    const activeSockets = new Set();
    const track = s => {
        if (!s) return;
        activeSockets.add(s);
        s.once('close', () => activeSockets.delete(s));
    };

    const server = http.createServer((req, res) => {
        track(req.socket);
        if (!isAuthorized(req)) {
            res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="VideoKit"' });
            res.end('Proxy Authentication Required');
            return;
        }
        // 明文 HTTP 代理请求转发（HTTPS 必须走 CONNECT 隧道，禁止降级明文）
        let target;
        try { target = new URL(req.url); } catch {
            res.writeHead(400);
            res.end('Bad Request');
            return;
        }
        if (target.protocol !== 'http:') {
            res.writeHead(400);
            res.end('Unsupported Protocol');
            return;
        }
        if (isBlockedHost(target.hostname)) {
            res.writeHead(403);
            res.end('Forbidden Target');
            return;
        }
        const method = String(req.method || '').toUpperCase();
        if (!/^[A-Z]+$/.test(method)) {
            res.writeHead(400);
            res.end('Bad Request');
            return;
        }
        const port = parseInt(target.port, 10) || 80;
        openSocks5Tunnel(socksCfg, target.hostname, port).then(({ socket: upstream, leftover }) => {
            track(upstream);
            const pathPart = stripCrlf(`${target.pathname || '/'}${target.search || ''}`);
            const headerLines = [`${method} ${pathPart} HTTP/1.1`];
            const rawHeaders = req.rawHeaders || [];
            for (let i = 0; i < rawHeaders.length; i += 2) {
                const k = stripCrlf(rawHeaders[i]);
                const v = stripCrlf(rawHeaders[i + 1]);
                if (!k || /^proxy-/i.test(k)) continue;
                headerLines.push(`${k}: ${v}`);
            }
            if (!req.headers.host) headerLines.push(`Host: ${stripCrlf(target.host)}`);
            headerLines.push('Connection: close', '', '');
            upstream.write(headerLines.join('\r\n'));
            if (leftover && leftover.length) req.socket.write(leftover);
            req.pipe(upstream);
            upstream.pipe(req.socket);
            upstream.on('error', () => { try { req.socket.destroy(); } catch { } });
            req.socket.on('error', () => { try { upstream.destroy(); } catch { } });
        }).catch(() => {
            try { res.writeHead(502); res.end('Bad Gateway'); } catch { }
        });
    });

    server.on('connect', (req, clientSocket, head) => {
        track(clientSocket);
        clientSocket.setNoDelay(true);
        if (!isAuthorized(req)) {
            clientSocket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="VideoKit"\r\n\r\n');
            return;
        }
        const dest = parseAuthority(req.url, 443);
        if (!dest) {
            clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
            return;
        }
        if (isBlockedHost(dest.host)) {
            clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
            return;
        }
        openSocks5Tunnel(socksCfg, dest.host, dest.port).then(({ socket: upstream, leftover }) => {
            track(upstream);
            clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (head && head.length) upstream.write(head);
            if (leftover && leftover.length) clientSocket.write(leftover);
            upstream.pipe(clientSocket);
            clientSocket.pipe(upstream);
            upstream.on('error', () => { try { clientSocket.destroy(); } catch { } });
            clientSocket.on('error', () => { try { upstream.destroy(); } catch { } });
        }).catch(() => {
            try { clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); } catch { }
        });
    });

    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.unref();
            const port = server.address().port;
            resolve({
                port,
                httpProxyUrl: `http://127.0.0.1:${port}`,
                authToken,
                proxyAuthHeader: expectedAuthHeader,
                close: () => new Promise(done => {
                    for (const s of activeSockets) {
                        try { s.destroy(); } catch { }
                    }
                    activeSockets.clear();
                    try { server.close(() => done()); } catch { done(); }
                }),
            });
        });
    });
}

module.exports = {
    parseSocks5Url,
    openSocks5Tunnel,
    createSocksHttpBridge,
};
