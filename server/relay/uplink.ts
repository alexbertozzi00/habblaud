// Uplink do escritório compartilhado: manda o escritório deste computador para o Habblaud central (HABBLAUD_RELAY_URL).
//
// A cada mudança do Office (no máximo um envio por segundo) e, sem mudança, a cada 15 s (o central tira quem fica
// calado), faz POST /api/relay/push com o estado completo (shared/relay.ts) e o token do membro. Falhou: tenta de
// novo com espera crescente (até 60 s) e avisa no log uma vez por motivo. Os agentes do demo não saem do computador.
import http from 'node:http';
import https from 'node:https';
import { buildRelayPacket, RELAY_PUSH_PATH, type RelayPacket } from '../../shared/relay';
import { isDemoId } from '../../shared/timeline';
import type { AgentInfo } from '../../shared/types';
import { tr } from '../../shared/i18n';
import { errMsg, log } from '../log';

export interface RelayUplinkConfig {
  /** Origem do central (https://escritorio.exemplo.com ou https://IP:4748), sem barra no fim. */
  url: string;
  token: string;
  /** Leva o detalhe das atividades (comandos, caminhos); HABBLAUD_RELAY_DETAILS=0 manda só o texto curto. */
  details: boolean;
  /** Certificado da CA (PEM) para confiar num central com certificado próprio (o do npm run remote:setup). */
  ca?: Buffer;
}

export interface RelayUplinkOptions {
  config: RelayUplinkConfig;
  version: string;
  agents: () => AgentInfo[];
  roomName: (roomId: string) => string;
  subscribe: (cb: () => void) => () => void;
  booting: () => boolean;
  /** Troca o envio (testes). Resolve com o status HTTP e a mensagem de erro, se houver. */
  send?: (packet: RelayPacket) => Promise<{ status: number; error?: string }>;
}

const MIN_INTERVAL_MS = 1_000;
const HEARTBEAT_MS = 15_000;
const MAX_BACKOFF_MS = 60_000;
const TIMEOUT_MS = 10_000;

export type RelayUplinkState = 'starting' | 'ok' | 'failing';

export class RelayUplink {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private unsubscribe: (() => void) | null = null;
  private inFlight = false;
  private pending = false;
  private lastSentAt = 0;
  private lastBody = '';
  private failures = 0;
  private stopped = true;
  state: RelayUplinkState = 'starting';
  lastError?: string;

  constructor(private readonly opts: RelayUplinkOptions) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.unsubscribe = this.opts.subscribe(() => this.schedule());
    this.heartbeat = setInterval(() => this.schedule(true), HEARTBEAT_MS);
    this.heartbeat.unref?.();
    this.schedule(true);
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.timer) clearTimeout(this.timer);
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.timer = null;
    this.heartbeat = null;
  }

  /** O pacote de agora (exposto para os testes). */
  packet(): RelayPacket {
    return buildRelayPacket(this.opts.agents(), { roomName: this.opts.roomName, details: this.opts.config.details, skip: (a) => isDemoId(a.id) }, this.opts.version);
  }

  private schedule(force = false): void {
    if (this.stopped) return;
    if (force) this.lastBody = '';
    if (this.inFlight) {
      this.pending = true;
      return;
    }
    if (this.timer) return;
    const backoff = this.failures ? Math.min(MAX_BACKOFF_MS, 2_000 * 2 ** (this.failures - 1)) : 0;
    const wait = Math.max(0, this.lastSentAt + Math.max(MIN_INTERVAL_MS, backoff) - Date.now());
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, wait);
    this.timer.unref?.();
  }

  /** Envia o pacote atual (se mudou desde o último envio bem-sucedido, ou no heartbeat). */
  async flush(): Promise<void> {
    if (this.opts.booting()) {
      // O escritório ainda está montando: espera o fim do boot para não mandar meia lista.
      if (!this.timer && !this.stopped) {
        this.timer = setTimeout(() => {
          this.timer = null;
          void this.flush();
        }, MIN_INTERVAL_MS);
        this.timer.unref?.();
      }
      return;
    }
    const packet = this.packet();
    const body = JSON.stringify(packet);
    if (body === this.lastBody) return;
    this.inFlight = true;
    this.lastSentAt = Date.now();
    try {
      const r = await (this.opts.send ?? ((p) => this.post(p)))(packet);
      if (r.status >= 200 && r.status < 300) {
        if (this.state !== 'ok') log.info(tr('Escritório compartilhado: conectado a {0} ({1} agente(s)).', [this.opts.config.url, packet.agents.length]));
        this.state = 'ok';
        this.lastError = undefined;
        this.failures = 0;
        this.lastBody = body;
      } else this.fail(tr('o central respondeu {0}{1}', [r.status, r.error ? `: ${r.error}` : '']));
    } catch (err) {
      this.fail(errMsg(err));
    } finally {
      this.inFlight = false;
      if (this.pending || this.failures) {
        this.pending = false;
        this.schedule(this.failures > 0);
      }
    }
  }

  private fail(reason: string): void {
    this.failures++;
    this.state = 'failing';
    if (reason !== this.lastError) log.warn(tr('Escritório compartilhado: falha ao enviar para {0} ({1}); tentando de novo.', [this.opts.config.url, reason]));
    this.lastError = reason;
  }

  private post(packet: RelayPacket): Promise<{ status: number; error?: string }> {
    const cfg = this.opts.config;
    const url = new URL(RELAY_PUSH_PATH, cfg.url);
    const data = Buffer.from(JSON.stringify(packet));
    const lib = url.protocol === 'https:' ? https : http;
    return new Promise((ok, fail) => {
      const req = lib.request(
        url,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': data.length,
            Authorization: `Bearer ${cfg.token}`,
            'User-Agent': `habblaud-relay/${this.opts.version}`,
          },
          timeout: TIMEOUT_MS,
          ...(cfg.ca && url.protocol === 'https:' ? { ca: cfg.ca } : {}),
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (c: Buffer) => {
            size += c.length;
            if (size <= 16_384) chunks.push(c);
          });
          res.on('end', () => {
            let error: string | undefined;
            const status = res.statusCode ?? 0;
            if (status >= 300) {
              try {
                const j = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { error?: unknown };
                if (typeof j.error === 'string') error = j.error.slice(0, 300);
              } catch {
                // corpo que não é JSON (ex.: um proxy na frente): fica só o status
              }
            }
            ok({ status, error });
          });
          res.on('error', fail);
        },
      );
      req.on('timeout', () => req.destroy(new Error(tr('sem resposta em {0} s', [TIMEOUT_MS / 1000]))));
      req.on('error', fail);
      req.end(data);
    });
  }
}
