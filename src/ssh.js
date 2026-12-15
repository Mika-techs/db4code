'use strict';
// SSH tunnel for a connection: one SSH client per live connection. Database connections each get their own forwarded
// channel (passed to the driver as its socket, so TLS still checks the database host name); tools that need a TCP
// port (mysqldump) get a local port forward on 127.0.0.1. The server's host key is checked by the caller.

const fs = require('fs');
const net = require('net');
const crypto = require('crypto');
const { Client } = require('ssh2');

/** OpenSSH-style fingerprint of a raw host key. */
function fingerprint(key) {
    return 'SHA256:' + crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
}

class Tunnel {
    /**
     * @param {{host: string, port: number, user: string, auth: string, keyFile: string}} ssh
     * @param {object} o
     * @param {string} [o.password]
     * @param {string} [o.passphrase]
     * @param {(fingerprint: string) => Promise<boolean>} o.verifyHostKey  true to accept the server's key
     * @param {number} [o.timeoutMs]
     */
    constructor(ssh, o) {
        this.ssh = ssh;
        this.o = o;
        this.client = null;
        this.ready = null;
        this.servers = [];
    }

    connect() {
        if (this.ready) {
            return this.ready;
        }
        this.ready = new Promise((resolve, reject) => {
            const client = new Client();
            const cfg = {
                host: this.ssh.host,
                port: this.ssh.port || 22,
                username: this.ssh.user,
                readyTimeout: this.o.timeoutMs || 20000,
                keepaliveInterval: 30000,
                hostVerifier: (key, verify) => {
                    Promise.resolve(this.o.verifyHostKey(fingerprint(key))).then(ok => verify(Boolean(ok)),
                        () => verify(false));
                },
            };
            if (this.ssh.auth === 'key') {
                cfg.privateKey = fs.readFileSync(this.ssh.keyFile);
                if (this.o.passphrase) {
                    cfg.passphrase = this.o.passphrase;
                }
            } else if (this.ssh.auth === 'agent') {
                cfg.agent = process.env.SSH_AUTH_SOCK;
                if (!cfg.agent) {
                    reject(new Error('SSH agent authentication needs a running agent (SSH_AUTH_SOCK is not set).'));
                    return;
                }
            } else {
                cfg.password = this.o.password || '';
            }
            let settled = false;
            client.on('ready', () => {
                settled = true;
                this.client = client;
                resolve(client);
            });
            client.on('error', err => {
                if (!settled) {
                    settled = true;
                    this.ready = null;
                    reject(sshError(err));
                }
            });
            client.on('close', () => {
                this.client = null;
                this.ready = null;
            });
            client.connect(cfg);
        });
        return this.ready;
    }

    /** A channel to host:port as seen from the SSH server. */
    async forward(host, port) {
        const client = await this.connect();
        return new Promise((resolve, reject) => {
            client.forwardOut('127.0.0.1', 0, host, port, (err, stream) => {
                if (err) {
                    reject(new Error(`The SSH server did not open a channel to ${host}:${port}: ${err.message}`));
                } else {
                    // mysql2 calls setNoDelay / setKeepAlive on its socket; a channel has neither
                    stream.setNoDelay = stream.setNoDelay || (() => stream);
                    stream.setKeepAlive = stream.setKeepAlive || (() => stream);
                    resolve(stream);
                }
            });
        });
    }

    /** A local port on 127.0.0.1 forwarded to host:port; closed with the tunnel. */
    async listen(host, port) {
        await this.connect();
        const server = net.createServer(sock => {
            this.forward(host, port).then(ch => {
                sock.pipe(ch).pipe(sock);
                sock.on('error', () => ch.destroy());
                ch.on('error', () => sock.destroy());
            }, () => sock.destroy());
        });
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', resolve);
        });
        this.servers.push(server);
        return { port: server.address().port, close: () => server.close() };
    }

    close() {
        for (const s of this.servers) {
            s.close();
        }
        this.servers = [];
        if (this.client) {
            this.client.end();
        }
        this.client = null;
        this.ready = null;
    }
}

function sshError(err) {
    const msg = String(err && err.message || err);
    if (/All configured authentication methods failed/i.test(msg)) {
        return Object.assign(new Error('SSH login failed: user, password or key not accepted.'), { sshAuth: true });
    }
    if (/host key|host denied|verification failed/i.test(msg) || (err && err.level === 'client-verification')) {
        return new Error('SSH host key not accepted.');
    }
    return new Error(`SSH: ${msg}`);
}

module.exports = { Tunnel, fingerprint };
