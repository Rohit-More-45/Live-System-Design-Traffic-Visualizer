// ── simulation.js ──────────────────────────────────────────────────────────
import databaseImg from './assets/database.png';
import loadBalancerImg from './assets/loadbalncer.png';
import queueImg from './assets/queue.png';
import redisImg from './assets/redis.png';
import heroImg from './assets/hero.png';

export const RATE_LIMIT_THRESHOLD = 15;

let _uid = 0;
export const uid = () => ++_uid;

// Nodes carry an `image` (imported PNG) where an asset exists,
// and fall back to `symbol` (emoji) where it doesn't.
export const NODES = {
  CLIENT_WEB: { id: 'CLIENT_WEB', label: 'Web Browser', symbol: '🌐', sublabel: 'Client', x: 12, y: 7, group: 'client' },
  CLIENT_MOBILE: { id: 'CLIENT_MOBILE', label: 'Mobile App', symbol: '📱', sublabel: 'Client', x: 50, y: 7, group: 'client' },
  CLIENT_API: { id: 'CLIENT_API', label: 'API Consumer', symbol: '⚡', sublabel: 'Client', x: 88, y: 7, group: 'client' },
  CDN: { id: 'CDN', label: 'CDN', image: heroImg, sublabel: 'Edge Cache', x: 50, y: 20, group: 'infra' },
  GATEWAY: { id: 'GATEWAY', label: 'API Gateway', symbol: '🔀', sublabel: 'Rate Limiter', x: 50, y: 33, group: 'infra' },
  LB: { id: 'LB', label: 'Load Balancer', image: loadBalancerImg, sublabel: 'Dispatcher', x: 50, y: 46, group: 'infra' },
  CACHE: { id: 'CACHE', label: 'Redis Cache', image: redisImg, sublabel: 'In-Memory', x: 18, y: 68, group: 'storage' },
  QUEUE: { id: 'QUEUE', label: 'Message Queue', image: queueImg, sublabel: 'Buffer', x: 50, y: 68, group: 'storage' },
  DB_PRIMARY: { id: 'DB_PRIMARY', label: 'DB Primary', image: databaseImg, sublabel: 'Write Node', x: 28, y: 83, group: 'db' },
  DB_REPLICA: { id: 'DB_REPLICA', label: 'DB Replica', image: databaseImg, sublabel: 'Read Node', x: 72, y: 83, group: 'db' },
  MONITOR: { id: 'MONITOR', label: 'Prometheus', symbol: '📡', sublabel: 'Metrics', x: 94, y: 46, group: 'monitor' },
};

export function makeHandler(index) {
  const positions = [
    { x: 18, y: 57 },
    { x: 50, y: 57 },
    { x: 82, y: 57 },
    { x: 10, y: 57 },
    { x: 34, y: 57 },
    { x: 66, y: 57 },
    { x: 90, y: 57 },
  ];
  const pos = positions[index % positions.length];
  return {
    id: `H${uid()}`,
    index,
    label: `Handler ${index + 1}`,
    symbol: '⚙️', // no matching PNG asset yet — add one and set `image` here
    x: pos.x,
    y: pos.y,
    load: 0,
    alive: true,
    requests: 0,
    totalServed: 0,
    group: 'handler',
  };
}

export function makeStats() {
  return {
    sent: 0, inFlight: 0, completed: 0, failed: 0,
    cacheHits: 0, cacheMisses: 0, totalLatency: 0, queueDepth: 0,
  };
}

export const isStaticRequest = () => Math.random() < 0.20;
export const isCacheHit = () => Math.random() < 0.50;
export const isReadRequest = () => Math.random() < 0.80;

export function pickHandler(handlers, algo, rrIndex) {
  const alive = handlers.filter(h => h.alive);
  if (!alive.length) return [null, rrIndex];
  if (algo === 'least') return [alive.reduce((a, b) => a.load < b.load ? a : b), rrIndex];
  const next = rrIndex % alive.length;
  return [alive[next], next + 1];
}

export function shouldScaleUp(handlers) {
  const alive = handlers.filter(h => h.alive);
  if (!alive.length) return false;
  const avg = alive.reduce((s, h) => s + h.load, 0) / alive.length;
  return avg > 75 && alive.length < 7;
}

export function shouldScaleDown(handlers, lowTickCount) {
  const alive = handlers.filter(h => h.alive);
  if (alive.length <= 3) return false;
  const avg = alive.reduce((s, h) => s + h.load, 0) / alive.length;
  return avg < 20 && lowTickCount > 10;
}