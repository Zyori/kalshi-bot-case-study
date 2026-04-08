import WebSocket from 'ws';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createSign } from 'node:crypto';
import type { KalshiWsMessage } from './types.js';
import { parseWsMessage } from './schemas.js';
import type { Config } from '../config.js';
import type pino from 'pino';

export interface WsSubscription {
  channel: string;
  marketTickers: string[];
}

export interface KalshiWsEvents {
  message: [KalshiWsMessage];
  connected: [];
  disconnected: [Error | undefined];
  error: [Error];
  sequenceGap: [{ marketTicker: string; expected: number; got: number }];
}

export class KalshiWsClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private readonly wsUrl: string;
  private readonly keyId: string;
  private readonly privateKey: string;
  private readonly logger: pino.Logger;
  private readonly stalenessTimeoutMs: number;
  private readonly heartbeatTimeoutMs: number;

  private subscriptions = new Map<string, WsSubscription>();
  private sequenceNumbers = new Map<number, number>(); // sid -> last seq
  private lastMessageTimestamps = new Map<string, number>(); // marketTicker -> ts
  private lastAnyMessageMs = Date.now();
  private reconnectAttempt = 0;
  private reconnecting = false;
  private closed = false;
  private stalenessInterval: ReturnType<typeof setInterval> | null = null;
  private heartbeatTimeout: ReturnType<typeof setTimeout> | null = null;
  private parseErrorCount = 0;
  private readonly parseErrorThreshold = 10;

  constructor(config: Config, logger: pino.Logger) {
    super();
    this.wsUrl = config.wsUrl;
    this.keyId = config.kalshiKeyId;
    this.privateKey = readFileSync(config.kalshiKeyPath, 'utf-8');
    this.logger = logger.child({ component: 'ws-client' });
    this.stalenessTimeoutMs = 30_000;
    this.heartbeatTimeoutMs = config.timing.heartbeatTimeoutMs;
  }

  private sign(timestampMs: number): string {
    const message = `${timestampMs}GET/trade-api/ws/v2`;
    const signer = createSign('RSA-SHA256');
    signer.update(message);
    signer.end();
    return signer.sign(
      { key: this.privateKey, padding: 6, saltLength: 32 },
      'base64',
    );
  }

  connect(): void {
    if (this.closed) return;

    const timestampMs = Date.now();
    const signature = this.sign(timestampMs);

    this.ws = new WebSocket(this.wsUrl, {
      headers: {
        'KALSHI-ACCESS-KEY': this.keyId,
        'KALSHI-ACCESS-TIMESTAMP': String(timestampMs),
        'KALSHI-ACCESS-SIGNATURE': signature,
      },
    });

    this.ws.on('open', () => {
      this.logger.info('WebSocket connected');
      this.reconnectAttempt = 0;
      this.reconnecting = false;
      this.parseErrorCount = 0;
      this.lastAnyMessageMs = Date.now();
      this.emit('connected');
      this.replaySubscriptions();
      this.startStalenessCheck();
      this.resetHeartbeat();
    });

    this.ws.on('message', (data: WebSocket.Data) => {
      this.lastAnyMessageMs = Date.now();
      this.resetHeartbeat();

      let raw: unknown;
      try {
        raw = JSON.parse(data.toString());
      } catch {
        this.logger.warn('Received non-JSON WebSocket message');
        return;
      }

      const result = parseWsMessage(raw);
      if (!result.ok) {
        // Don't count unknown message types toward error threshold
        if (result.error.code === 'UNKNOWN_TYPE') {
          this.logger.debug({ message: result.error.message }, 'Ignoring unknown WS message type');
          return;
        }
        this.parseErrorCount++;
        this.logger.warn({ error: result.error, parseErrorCount: this.parseErrorCount }, 'Failed to parse WS message');
        if (this.parseErrorCount >= this.parseErrorThreshold) {
          this.logger.error('Parse error threshold exceeded, triggering recovery');
          this.emit('error', new Error('Parse error threshold exceeded'));
        }
        return;
      }

      const msg = result.value;

      // Sequence number validation — seq is per-sid (subscription)
      // Non-orderbook messages (subscribed, etc.) also increment seq, so small gaps are normal
      if (msg.type === 'orderbook_snapshot' || msg.type === 'orderbook_delta') {
        const lastSeq = this.sequenceNumbers.get(msg.sid);
        if (lastSeq !== undefined && msg.seq > lastSeq + 1) {
          const gap = msg.seq - lastSeq - 1;
          // Only emit sequence gap for large gaps that indicate real data loss
          if (gap > 10) {
            this.logger.warn(
              { sid: msg.sid, expected: lastSeq + 1, got: msg.seq, gap, market: msg.msg.market_ticker },
              'Large sequence gap detected',
            );
            this.emit('sequenceGap', {
              marketTicker: msg.msg.market_ticker,
              expected: lastSeq + 1,
              got: msg.seq,
            });
          }
        }
        this.sequenceNumbers.set(msg.sid, msg.seq);
        this.lastMessageTimestamps.set(msg.msg.market_ticker, Date.now());
      }

      this.emit('message', msg);
    });

    this.ws.on('close', (code, reason) => {
      this.logger.warn({ code, reason: reason.toString() }, 'WebSocket closed');
      this.cleanup();
      this.emit('disconnected', undefined);
      if (!this.closed) {
        this.scheduleReconnect();
      }
    });

    this.ws.on('error', (error) => {
      this.logger.error({ err: error }, 'WebSocket error');
      this.emit('error', error);
    });
  }

  subscribe(channel: string, marketTickers: string[]): void {
    const key = `${channel}:${marketTickers.sort().join(',')}`;
    this.subscriptions.set(key, { channel, marketTickers });

    if (this.ws?.readyState === WebSocket.OPEN) {
      this.sendSubscribe(channel, marketTickers);
    }
  }

  close(): void {
    this.closed = true;
    this.cleanup();
    this.ws?.close();
  }

  isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  getStaleMarkets(): string[] {
    const now = Date.now();
    const stale: string[] = [];
    for (const [ticker, ts] of this.lastMessageTimestamps) {
      if (now - ts > this.stalenessTimeoutMs) {
        stale.push(ticker);
      }
    }
    return stale;
  }

  private sendSubscribe(channel: string, marketTickers: string[]): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    if (marketTickers.length === 0) {
      // Personal channels (fill, user_orders) don't need market tickers
      this.ws.send(JSON.stringify({
        id: Date.now(),
        cmd: 'subscribe',
        params: { channels: [channel] },
      }));
      this.logger.info({ channel }, 'Subscribed to personal channel');
      return;
    }

    // Batch subscriptions to avoid oversized messages (max ~100 tickers per message)
    const BATCH_SIZE = 100;
    for (let i = 0; i < marketTickers.length; i += BATCH_SIZE) {
      const batch = marketTickers.slice(i, i + BATCH_SIZE);
      this.ws.send(JSON.stringify({
        id: Date.now() + i,
        cmd: 'subscribe',
        params: { channels: [channel], market_tickers: batch },
      }));
    }

    this.logger.info({ channel, tickerCount: marketTickers.length }, 'Subscribed');
  }

  private replaySubscriptions(): void {
    for (const sub of this.subscriptions.values()) {
      this.sendSubscribe(sub.channel, sub.marketTickers);
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnecting || this.closed) return;
    this.reconnecting = true;

    const baseDelay = 1000;
    const maxDelay = 30_000;
    const jitter = Math.random() * 1000;
    const delay = Math.min(baseDelay * Math.pow(2, this.reconnectAttempt) + jitter, maxDelay);

    this.logger.info({ attempt: this.reconnectAttempt + 1, delayMs: Math.round(delay) }, 'Scheduling reconnect');
    this.reconnectAttempt++;

    setTimeout(() => {
      this.reconnecting = false;
      this.connect();
    }, delay);
  }

  private startStalenessCheck(): void {
    this.stopStalenessCheck();
    this.stalenessInterval = setInterval(() => {
      const stale = this.getStaleMarkets();
      if (stale.length > 0) {
        this.logger.debug({ staleCount: stale.length }, 'Stale market data detected');
      }
    }, 5000);
  }

  private stopStalenessCheck(): void {
    if (this.stalenessInterval) {
      clearInterval(this.stalenessInterval);
      this.stalenessInterval = null;
    }
  }

  private resetHeartbeat(): void {
    if (this.heartbeatTimeout) {
      clearTimeout(this.heartbeatTimeout);
    }
    this.heartbeatTimeout = setTimeout(() => {
      this.logger.warn('Heartbeat timeout, reconnecting');
      this.ws?.close();
    }, this.heartbeatTimeoutMs);
  }

  private cleanup(): void {
    this.stopStalenessCheck();
    if (this.heartbeatTimeout) {
      clearTimeout(this.heartbeatTimeout);
      this.heartbeatTimeout = null;
    }
  }
}
