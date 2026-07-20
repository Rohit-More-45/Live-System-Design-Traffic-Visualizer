import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  NODES, makeHandler, makeStats,
  isStaticRequest, isCacheHit, isReadRequest,
  pickHandler, shouldScaleUp, shouldScaleDown, uid,
  RATE_LIMIT_THRESHOLD,
} from './simulation';
import { Play, Pause, RotateCcw } from 'lucide-react';
import { ResponsiveContainer, LineChart, Line, XAxis, YAxis, Tooltip as RTooltip } from 'recharts';
import './App.css';

// ── Constants ─────────────────────────────────────────────────────────────
const CLIENTS = ['CLIENT_WEB', 'CLIENT_MOBILE', 'CLIENT_API'];
const TICK_BASE = 900;
const PKT_SLOW = 2200;
const PKT_FAST = 1400;

const C = { flow: '#5eb1ff', ok: '#3dd9a4', fail: '#ff6b7a', path: '#ffc65c' };

// What each component actually does — shown on hover
const NODE_INFO = {
  CLIENT_WEB: 'Browser-based users sending requests to the app.',
  CLIENT_MOBILE: 'iOS / Android app instances issuing API calls.',
  CLIENT_API: 'Third-party or internal services calling the API directly.',
  CDN: 'Caches static assets at the edge. Serves eligible requests instantly without touching the backend.',
  GATEWAY: 'Entry point for dynamic requests. Applies rate limiting before forwarding to the load balancer.',
  LB: 'Distributes incoming requests across healthy handlers (round-robin or least-connections).',
  CACHE: 'In-memory lookup checked before the database. Hits return instantly; misses fall through to the queue.',
  QUEUE: "Buffers requests waiting on the database so a traffic burst doesn't overwhelm it.",
  DB_PRIMARY: 'Handles all writes. Source of truth for the system.',
  DB_REPLICA: 'Serves read queries, kept in sync with the primary.',
};
const HANDLER_INFO = 'Processes request logic. Auto-scales with load — click to kill/revive and watch traffic reroute.';

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function pct(v, d) { return (v / 100) * d; }
function nodeColor(node) {
  const map = { client: C.flow, infra: '#94a3b8', handler: C.ok, storage: C.path, db: C.path };
  return map[node.group] || '#94a3b8';
}

// ── App ──────────────────────────────────────────────────────────────────
export default function App() {
  const [handlers, setHandlers] = useState(() => [makeHandler(0), makeHandler(1), makeHandler(2)]);
  const [packets, setPackets] = useState([]);
  const [stats, setStats] = useState(makeStats);
  const [history, setHistory] = useState([]);
  const [lbAlgo, setLbAlgo] = useState('round');
  const [speed, setSpeed] = useState(1);
  const [queueDepth, setQueueDepth] = useState(0);
  const [nodeGlow, setNodeGlow] = useState({});
  const [scaleEvent, setScaleEvent] = useState(null);
  const [customBurst, setCustomBurst] = useState('');
  const [running, setRunning] = useState(false);
  const [hoverInfo, setHoverInfo] = useState(null);

  const rrRef = useRef(0);
  const lowTicksRef = useRef(0);
  const handlersRef = useRef(handlers);
  const queueRef = useRef(0);
  handlersRef.current = handlers;
  queueRef.current = queueDepth;

  const glow = useCallback((id, dur = 700) => {
    setNodeGlow(p => ({ ...p, [id]: (p[id] || 0) + 1 }));
    setTimeout(() => setNodeGlow(p => ({ ...p, [id]: Math.max(0, (p[id] || 0) - 1) })), dur);
  }, []);

  const spawn = useCallback((from, to, color, delay = 0, dur = PKT_SLOW) => {
    setPackets(p => [...p, { id: uid(), from, to, color, progress: 0, startTime: Date.now() + delay, dur }]);
  }, []);

  const fireRequest = useCallback((clientId, burstCount, rrLocalRef) => {
    const t0 = Date.now();
    glow(clientId);
    spawn(clientId, 'CDN', C.flow);
    setStats(s => ({ ...s, sent: s.sent + 1, inFlight: s.inFlight + 1 }));

    setTimeout(() => {
      glow('CDN');
      if (isStaticRequest()) {
        spawn('CDN', clientId, C.ok);
        setTimeout(() => {
          glow(clientId);
          setStats(s => ({ ...s, inFlight: Math.max(0, s.inFlight - 1), completed: s.completed + 1, totalLatency: s.totalLatency + (Date.now() - t0) }));
        }, PKT_FAST);
        return;
      }
      spawn('CDN', 'GATEWAY', C.flow);
      setTimeout(() => {
        glow('GATEWAY');
        if (burstCount > RATE_LIMIT_THRESHOLD && Math.random() < 0.55) {
          spawn('GATEWAY', clientId, C.fail);
          setTimeout(() => setStats(s => ({ ...s, inFlight: Math.max(0, s.inFlight - 1), failed: s.failed + 1 })), PKT_FAST);
          return;
        }
        spawn('GATEWAY', 'LB', C.flow);
        setTimeout(() => {
          glow('LB');
          const [handler, nextRR] = pickHandler(handlersRef.current, lbAlgo, rrLocalRef.current);
          rrLocalRef.current = nextRR;
          if (!handler) {
            setStats(s => ({ ...s, inFlight: Math.max(0, s.inFlight - 1), failed: s.failed + 1 }));
            return;
          }
          spawn('LB', handler.id, C.flow);
          setHandlers(prev => prev.map(h => h.id === handler.id ? { ...h, load: Math.min(100, h.load + 14), requests: h.requests + 1 } : h));

          setTimeout(() => {
            glow(handler.id);
            spawn(handler.id, 'CACHE', C.path, 0, PKT_SLOW);
            setTimeout(() => {
              glow('CACHE');
              if (isCacheHit()) {
                setStats(s => ({ ...s, cacheHits: s.cacheHits + 1 }));
                spawn('CACHE', handler.id, C.ok, 0, PKT_FAST);
                setTimeout(() => {
                  spawn(handler.id, 'LB', C.ok, 0, PKT_FAST);
                  setTimeout(() => {
                    spawn('LB', 'GATEWAY', C.ok, 0, PKT_FAST);
                    setTimeout(() => {
                      spawn('GATEWAY', 'CDN', C.ok, 0, PKT_FAST);
                      setTimeout(() => {
                        spawn('CDN', clientId, C.ok, 0, PKT_FAST);
                        setTimeout(() => {
                          glow(clientId);
                          setHandlers(prev => prev.map(h => h.id === handler.id ? { ...h, load: Math.max(0, h.load - 14), requests: Math.max(0, h.requests - 1), totalServed: h.totalServed + 1 } : h));
                          setStats(s => ({ ...s, inFlight: Math.max(0, s.inFlight - 1), completed: s.completed + 1, totalLatency: s.totalLatency + (Date.now() - t0) }));
                        }, PKT_FAST);
                      }, PKT_FAST);
                    }, PKT_FAST);
                  }, PKT_FAST);
                }, PKT_FAST);
              } else {
                setStats(s => ({ ...s, cacheMisses: s.cacheMisses + 1 }));
                spawn('CACHE', 'QUEUE', C.path, 0, PKT_SLOW);
                setQueueDepth(q => q + 1);
                const qWait = Math.min(queueRef.current * 180, 1800);
                setTimeout(() => {
                  setQueueDepth(q => Math.max(0, q - 1));
                  const isRead = isReadRequest();
                  const dbNode = isRead ? 'DB_REPLICA' : 'DB_PRIMARY';
                  spawn('QUEUE', dbNode, C.path, 0, PKT_SLOW);
                  setTimeout(() => {
                    glow(dbNode);
                    if (!isRead) spawn('DB_PRIMARY', 'DB_REPLICA', C.path, 200, PKT_SLOW);
                    spawn(dbNode, handler.id, C.ok, 0, PKT_SLOW);
                    setTimeout(() => {
                      spawn(handler.id, 'LB', C.ok, 0, PKT_FAST);
                      setTimeout(() => {
                        spawn('LB', 'GATEWAY', C.ok, 0, PKT_FAST);
                        setTimeout(() => {
                          spawn('GATEWAY', 'CDN', C.ok, 0, PKT_FAST);
                          setTimeout(() => {
                            spawn('CDN', clientId, C.ok, 0, PKT_FAST);
                            setTimeout(() => {
                              glow(clientId);
                              setHandlers(prev => prev.map(h => h.id === handler.id ? { ...h, load: Math.max(0, h.load - 14), requests: Math.max(0, h.requests - 1), totalServed: h.totalServed + 1 } : h));
                              setStats(s => ({ ...s, inFlight: Math.max(0, s.inFlight - 1), completed: s.completed + 1, totalLatency: s.totalLatency + (Date.now() - t0) }));
                            }, PKT_FAST);
                          }, PKT_FAST);
                        }, PKT_FAST);
                      }, PKT_FAST);
                    }, PKT_SLOW);
                  }, PKT_SLOW);
                }, qWait + 250);
              }
            }, PKT_SLOW);
          }, PKT_SLOW);
        }, PKT_SLOW);
      }, PKT_SLOW);
    }, PKT_SLOW);
  }, [glow, spawn, lbAlgo]);

  const fireBurst = useCallback((count) => {
    const rrLocal = { current: rrRef.current };
    for (let i = 0; i < count; i++) {
      const cid = CLIENTS[Math.floor(Math.random() * CLIENTS.length)];
      setTimeout(() => fireRequest(cid, count, rrLocal), i * 60);
    }
    rrRef.current = rrLocal.current;
  }, [fireRequest]);

  useEffect(() => {
    const iv = setInterval(() => {
      const h = handlersRef.current;
      setHandlers(prev => prev.map(h => ({ ...h, load: Math.max(0, h.load - 6) })));
      if (shouldScaleUp(h)) {
        const newH = makeHandler(h.length);
        const positions = [18, 50, 82, 10, 34, 66, 90];
        newH.x = positions[h.length % positions.length];
        setHandlers(prev => [...prev, newH]);
        setScaleEvent('up');
        setTimeout(() => setScaleEvent(null), 1500);
      } else if (shouldScaleDown(h, lowTicksRef.current)) {
        const alive = h.filter(x => x.alive);
        const last = alive[alive.length - 1];
        setHandlers(prev => prev.filter(x => x.id !== last.id));
        setScaleEvent('down');
        setTimeout(() => setScaleEvent(null), 1500);
        lowTicksRef.current = 0;
      } else {
        const alive = h.filter(x => x.alive);
        const avg = alive.length ? alive.reduce((s, x) => s + x.load, 0) / alive.length : 0;
        lowTicksRef.current = avg < 20 ? lowTicksRef.current + 1 : 0;
      }
    }, TICK_BASE / speed);
    return () => clearInterval(iv);
  }, [speed]);

  useEffect(() => {
    const iv = setInterval(() => {
      setStats(s => {
        setHistory(h => [...h.slice(-29), { t: h.length, sent: s.sent, completed: s.completed }]);
        return s;
      });
    }, 1000);
    return () => clearInterval(iv);
  }, []);

  useEffect(() => {
    let raf;
    function tick() {
      const now = Date.now();
      setPackets(list => list.map(p => ({ ...p, progress: clamp((now - p.startTime) / p.dur, 0, 1) })).filter(p => p.progress < 1));
      raf = requestAnimationFrame(tick);
    }
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);

  useEffect(() => {
    if (!running) return;
    const iv = setInterval(() => fireBurst(2 + Math.floor(Math.random() * 4)), TICK_BASE / speed);
    return () => clearInterval(iv);
  }, [running, speed, fireBurst]);

  const toggleHandler = useCallback((id) => {
    setHandlers(prev => prev.map(h => h.id === id ? { ...h, alive: !h.alive, load: 0 } : h));
  }, []);

  const reset = useCallback(() => {
    setHandlers([makeHandler(0), makeHandler(1), makeHandler(2)]);
    setPackets([]); setHistory([]);
    setStats(makeStats()); setQueueDepth(0);
    setNodeGlow({}); setRunning(false);
    rrRef.current = 0; lowTicksRef.current = 0;
  }, []);

  const hitRate = (stats.cacheHits + stats.cacheMisses) > 0 ? ((stats.cacheHits / (stats.cacheHits + stats.cacheMisses)) * 100).toFixed(1) : '0.0';
  const avgLatency = stats.completed > 0 ? Math.round(stats.totalLatency / stats.completed) : 0;
  const alive = handlers.filter(h => h.alive);

  function getNodeById(id) {
    if (NODES[id]) return NODES[id];
    return handlers.find(h => h.id === id) || null;
  }

  return (
    <div className="flex flex-col h-screen overflow-hidden" style={{ background: 'var(--bg)', color: 'var(--text)' }}>
      {/* Header */}
      <header className="flex items-center justify-between h-14 px-6 flex-shrink-0"
        style={{ background: 'var(--bg-raised)', borderBottom: '1px solid var(--line)' }}>
        <div className="flex items-center gap-3">
          <span className={`w-2 h-2 rounded-full flex-shrink-0 ${running ? 'live-dot' : ''}`}
            style={{ background: running ? 'var(--ok)' : 'var(--text-faint)' }} />
          <span className="font-display font-semibold text-[15px] tracking-tight">SysViz</span>
          <span className="eyebrow hidden sm:inline" style={{ letterSpacing: '.12em' }}>Live traffic visualizer</span>
        </div>

        <div className="flex-1 flex justify-center">
          {scaleEvent && (
            <div className="pill-pop font-mono text-[11px] font-medium px-3 py-1 rounded-full border"
              style={scaleEvent === 'up'
                ? { background: 'rgba(61,217,164,.1)', color: 'var(--ok)', borderColor: 'rgba(61,217,164,.25)' }
                : { background: 'rgba(255,107,122,.1)', color: 'var(--fail)', borderColor: 'rgba(255,107,122,.25)' }}>
              {scaleEvent === 'up' ? '▲ Scaling up' : '▼ Scaling down'}
            </div>
          )}
        </div>

        <div className="flex gap-2">
          <button onClick={() => setRunning(r => !r)}
            className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-medium transition-colors"
            style={running
              ? { background: 'rgba(255,198,92,.12)', color: 'var(--path)', border: '1px solid rgba(255,198,92,.25)' }
              : { background: 'rgba(94,177,255,.12)', color: 'var(--flow)', border: '1px solid rgba(94,177,255,.25)' }}>
            {running ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
            {running ? 'Pause' : 'Auto'}
          </button>
          <button onClick={reset}
            className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-medium transition-colors"
            style={{ background: 'var(--bg-inset)', color: 'var(--text-dim)', border: '1px solid var(--line)' }}>
            <RotateCcw className="w-3.5 h-3.5" /> Reset
          </button>
        </div>
      </header>

      <div className="flex flex-1 overflow-hidden min-h-0">
        {/* Canvas */}
        <div className="flex-1 relative p-5 min-w-0">
          <div className="absolute top-8 left-8 z-10 eyebrow">System Topology</div>
          <Canvas
            handlers={handlers}
            packets={packets}
            nodeGlow={nodeGlow}
            getNodeById={getNodeById}
            queueDepth={queueDepth}
            onToggleHandler={toggleHandler}
            onHover={setHoverInfo}
          />
          {hoverInfo && (
            <div className="absolute z-30 rounded-xl px-3.5 py-2.5 text-xs pointer-events-none max-w-[230px]"
              style={{
                left: hoverInfo.x + 14, top: hoverInfo.y - 10,
                background: 'var(--bg-raised)', border: '1px solid var(--line-strong)',
                boxShadow: '0 12px 32px rgba(0,0,0,.55)', color: 'var(--text-dim)',
              }}>
              <div className="font-semibold mb-1 flex items-center gap-1.5" style={{ color: 'var(--text)' }}>
                {hoverInfo.image ? (
                  <img src={hoverInfo.image} alt="" className="w-4 h-4 object-contain" />
                ) : (
                  <span>{hoverInfo.symbol}</span>
                )}
                <span>{hoverInfo.title}</span>
              </div>
              <div className="leading-snug">{hoverInfo.desc}</div>
              {hoverInfo.extra && (
                <div className="font-mono mt-1.5 pt-1.5" style={{ color: 'var(--text-faint)', borderTop: '1px solid var(--line)' }}>
                  {hoverInfo.extra}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Panel */}
        <aside className="w-80 flex-shrink-0 overflow-y-auto p-4 flex flex-col gap-3 scrollbar-thin"
          style={{ background: 'var(--bg)', borderLeft: '1px solid var(--line)' }}>

          <Section title="Send Traffic">
            <div className="grid grid-cols-4 gap-2 mb-3">
              {[5, 10, 50, 100].map(n => (
                <button key={n} onClick={() => fireBurst(n)} className="btn-burst">{n}</button>
              ))}
            </div>
            <div className="flex gap-2">
              <input
                type="number" min="1" max="500" placeholder="Custom amount"
                value={customBurst} onChange={e => setCustomBurst(e.target.value)}
                className="flex-1 min-w-0 rounded-lg text-sm px-3 py-2 outline-none font-mono"
                style={{ background: 'var(--bg-inset)', border: '1px solid var(--line)', color: 'var(--text)' }}
              />
              <button
                onClick={() => { const n = parseInt(customBurst); if (n > 0) fireBurst(Math.min(n, 500)); }}
                className="px-4 rounded-lg text-sm font-medium active:scale-95 transition-all"
                style={{ background: 'var(--line-strong)', color: 'var(--text)' }}>
                Send
              </button>
            </div>
          </Section>

          <Section title="Settings">
            <div className="mb-4">
              <div className="flex justify-between text-xs mb-2" style={{ color: 'var(--text-faint)' }}>
                <span>Speed</span>
                <span className="font-mono font-medium" style={{ color: 'var(--text)' }}>{speed}×</span>
              </div>
              <input type="range" min="0.25" max="4" step="0.25" value={speed}
                onChange={e => setSpeed(Number(e.target.value))} className="w-full" />
            </div>
            <div>
              <div className="text-xs mb-2" style={{ color: 'var(--text-faint)' }}>Load Balancing</div>
              <div className="flex rounded-lg p-0.5 gap-0.5" style={{ background: 'var(--bg-inset)', border: '1px solid var(--line)' }}>
                {[['round', 'Round-robin'], ['least', 'Least conn.']].map(([val, label]) => (
                  <button key={val} onClick={() => setLbAlgo(val)}
                    className="flex-1 py-1.5 rounded-md text-xs font-medium transition-colors"
                    style={lbAlgo === val
                      ? { background: 'var(--line-strong)', color: 'var(--text)' }
                      : { color: 'var(--text-faint)' }}>
                    {label}
                  </button>
                ))}
              </div>
            </div>
          </Section>

          <Section title="Live Stats">
            <div className="grid grid-cols-2 gap-2 mb-3">
              <Stat label="Sent" val={stats.sent} col="var(--text)" />
              <Stat label="In-flight" val={stats.inFlight} col={C.flow} />
              <Stat label="Completed" val={stats.completed} col={C.ok} />
              <Stat label="Failed" val={stats.failed} col={C.fail} />
            </div>
            <div className="h-16 mb-3 rounded-lg overflow-hidden" style={{ background: 'var(--bg-inset)', border: '1px solid var(--line)' }}>
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={history} margin={{ top: 8, right: 8, bottom: 4, left: 8 }}>
                  <XAxis dataKey="t" hide /><YAxis hide />
                  <RTooltip contentStyle={{ background: '#0f141c', border: '1px solid #263140', borderRadius: 8, fontSize: 11 }} labelFormatter={() => ''} />
                  <Line type="monotone" dataKey="sent" stroke={C.flow} dot={false} strokeWidth={1.5} />
                  <Line type="monotone" dataKey="completed" stroke={C.ok} dot={false} strokeWidth={1.5} />
                </LineChart>
              </ResponsiveContainer>
            </div>
            <div className="flex flex-col gap-1.5 text-sm">
              <Row label="Cache hit rate" val={`${hitRate}%`} />
              <Row label="Avg latency" val={`${avgLatency} ms`} />
              <Row label="Active handlers" val={alive.length} />
              <Row label="Queue depth" val={queueDepth} warn={queueDepth > 8} />
            </div>
          </Section>

          <Section title="Handlers">
            <div className="flex flex-col gap-1.5">
              {handlers.map(h => (
                <div key={h.id} onClick={() => toggleHandler(h.id)}
                  title={h.alive ? 'Click to kill' : 'Click to revive'}
                  className={`flex items-center gap-2.5 px-2.5 py-2 rounded-lg cursor-pointer transition-colors ${h.alive ? '' : 'opacity-40'}`}
                  style={{ background: 'var(--bg-inset)', border: '1px solid var(--line)' }}>
                  <span className="text-sm leading-none flex-shrink-0">{h.alive ? '⚙️' : '💀'}</span>
                  <span className="font-mono text-[11px] w-14 flex-shrink-0" style={{ color: 'var(--text-dim)' }}>{h.label}</span>
                  <div className="flex-1 h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--line)' }}>
                    <div className="h-full rounded-full transition-all duration-500"
                      style={{
                        width: `${h.alive ? h.load : 0}%`,
                        background: h.load > 75 ? 'var(--fail)' : h.load > 45 ? 'var(--path)' : 'var(--flow)',
                      }} />
                  </div>
                  <span className="font-mono text-[11px] w-9 text-right" style={{ color: 'var(--text-faint)' }}>
                    {h.alive ? `${Math.round(h.load)}%` : '—'}
                  </span>
                </div>
              ))}
            </div>
          </Section>

          <div className="flex items-center gap-4 text-xs px-1 pt-2 mt-auto"
            style={{ color: 'var(--text-faint)', borderTop: '1px solid var(--line)' }}>
            <LegendDot color={C.flow} label="In progress" />
            <LegendDot color={C.ok} label="Success" />
            <LegendDot color={C.fail} label="Failed" />
          </div>
        </aside>
      </div>
    </div>
  );
}

// ── Canvas ───────────────────────────────────────────────────────────────
const VW = 1000, VH = 720;

function Canvas({ handlers, packets, nodeGlow, getNodeById, queueDepth, onToggleHandler, onHover }) {
  const allNodes = [...Object.values(NODES), ...handlers].filter(n => n.id !== 'MONITOR');

  const coord = (id) => {
    const n = getNodeById(id);
    return n ? { x: pct(n.x, VW), y: pct(n.y, VH) } : null;
  };
  const packetPos = (p) => {
    const a = coord(p.from), b = coord(p.to);
    if (!a || !b) return null;
    const t = p.progress < 0.5 ? 2 * p.progress ** 2 : 1 - ((-2 * p.progress + 2) ** 2) / 2;
    return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
  };

  const edges = [
    { a: 'CLIENT_WEB', b: 'CDN' }, { a: 'CLIENT_MOBILE', b: 'CDN' }, { a: 'CLIENT_API', b: 'CDN' },
    { a: 'CDN', b: 'GATEWAY' }, { a: 'GATEWAY', b: 'LB' },
    ...handlers.map(h => ({ a: 'LB', b: h.id })),
    ...handlers.map(h => ({ a: h.id, b: 'CACHE' })),
    { a: 'CACHE', b: 'QUEUE' }, { a: 'QUEUE', b: 'DB_PRIMARY' }, { a: 'QUEUE', b: 'DB_REPLICA' },
    { a: 'DB_PRIMARY', b: 'DB_REPLICA', sync: true },
  ];

  return (
    <div className="canvas-surface relative w-full h-full rounded-2xl overflow-hidden" style={{ border: '1px solid var(--line-strong)' }}>
      <svg viewBox={`0 0 ${VW} ${VH}`} className="absolute inset-0 w-full h-full" preserveAspectRatio="xMidYMid meet">
        <defs>
          <marker id="arr" markerWidth="6" markerHeight="6" refX="3" refY="3" orient="auto">
            <path d="M0,0 L6,3 L0,6 Z" fill="rgba(180,200,230,0.14)" />
          </marker>
          <filter id="pkt-glow" x="-120%" y="-120%" width="340%" height="340%">
            <feGaussianBlur stdDeviation="3.2" result="b" />
            <feMerge>
              <feMergeNode in="b" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>

        {edges.map((e, i) => {
          const a = coord(e.a), b = coord(e.b);
          if (!a || !b) return null;
          return (
            <line key={i} x1={a.x} y1={a.y} x2={b.x} y2={b.y}
              className={e.sync ? 'edge-sync' : undefined}
              stroke={e.sync ? 'rgba(255,198,92,0.3)' : 'rgba(180,200,230,0.1)'}
              strokeWidth={e.sync ? 1 : 1.2} strokeDasharray={e.sync ? '5 6' : 'none'} markerEnd="url(#arr)" />
          );
        })}

        {packets.map(p => {
          const pos = packetPos(p);
          if (!pos) return null;
          return (
            <g key={p.id} filter="url(#pkt-glow)">
              <circle cx={pos.x} cy={pos.y} r={4.5} fill={p.color} />
              <circle cx={pos.x} cy={pos.y} r={1.8} fill="rgba(255,255,255,0.85)" />
            </g>
          );
        })}
      </svg>

      {allNodes.map(node => {
        const isHandler = node.group === 'handler';
        const isDead = isHandler && !node.alive;
        const active = (nodeGlow[node.id] || 0) > 0;
        const symbol = isDead ? '💀' : isHandler ? '⚙️' : (node.symbol || '❔');
        const image = !isDead && !isHandler ? node.image : null;
        const desc = isHandler ? HANDLER_INFO : (NODE_INFO[node.id] || '');
        const extra = isHandler ? (isDead ? 'Offline' : `${Math.round(node.load)}% load`) : null;
        const accent = nodeColor(node);
        const ringLen = 2 * Math.PI * 10;

        return (
          <div key={node.id}
            className={`absolute -translate-x-1/2 -translate-y-1/2 ${isHandler ? 'cursor-pointer node-clickable' : 'cursor-default'}`}
            style={{ left: `${node.x}%`, top: `${node.y}%` }}
            onClick={isHandler ? () => onToggleHandler(node.id) : undefined}
            onMouseEnter={(e) => onHover({ x: e.clientX, y: e.clientY, title: isDead ? `${node.label} (offline)` : node.label, desc, extra, symbol, image })}
            onMouseMove={(e) => onHover(h => h && ({ ...h, x: e.clientX, y: e.clientY }))}
            onMouseLeave={() => onHover(null)}
          >
            <div className={`node-card relative flex flex-col items-center justify-center px-3.5 py-2.5 ${active ? 'is-active' : ''} ${isDead ? 'is-dead' : ''}`}
              style={{ color: accent, minWidth: isHandler ? 74 : 86 }}
            >
              {node.id === 'QUEUE' && queueDepth > 0 && (
                <span className="absolute -top-2 -right-2 min-w-[18px] h-[18px] px-1 rounded-full font-mono text-[10px] font-bold flex items-center justify-center"
                  style={{ background: 'var(--path)', color: '#1a1305', boxShadow: '0 0 10px rgba(255,198,92,.5)' }}>
                  {queueDepth}
                </span>
              )}

              {isHandler && !isDead ? (
                <div className="relative flex items-center justify-center mb-1" style={{ width: 26, height: 26 }}>
                  <svg className="load-ring absolute inset-0" width="26" height="26" viewBox="0 0 24 24">
                    <circle cx="12" cy="12" r="10" fill="none" stroke="var(--line)" strokeWidth="2" />
                    <circle cx="12" cy="12" r="10" fill="none" strokeWidth="2" strokeLinecap="round"
                      stroke={node.load > 75 ? 'var(--fail)' : node.load > 45 ? 'var(--path)' : 'var(--ok)'}
                      strokeDasharray={ringLen}
                      strokeDashoffset={ringLen * (1 - node.load / 100)} />
                  </svg>
                  <span className="text-[13px] leading-none relative">{symbol}</span>
                </div>
              ) : image ? (
                <img src={image} alt={node.label} className="w-5 h-5 object-contain mb-1" />
              ) : (
                <span className="text-base leading-none mb-1">{symbol}</span>
              )}

              <span className="text-[10px] font-medium leading-none text-center" style={{ color: isDead ? 'var(--text-faint)' : 'var(--text)' }}>
                {isDead ? 'Offline' : node.label}
              </span>
              {isHandler && !isDead && (
                <span className="font-mono text-[9px] leading-none mt-1" style={{ color: 'var(--text-faint)' }}>
                  {Math.round(node.load)}%
                </span>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ── Small components ─────────────────────────────────────────────────────
function Section({ title, children }) {
  return (
    <div className="panel-section">
      <div className="eyebrow mb-3">{title}</div>
      {children}
    </div>
  );
}

function Stat({ label, val, col }) {
  return (
    <div className="rounded-lg px-3 py-2.5" style={{ background: 'var(--bg-inset)', border: '1px solid var(--line)' }}>
      <div className="font-mono text-lg font-semibold leading-none mb-1" style={{ color: col }}>{val}</div>
      <div className="text-[10px]" style={{ color: 'var(--text-faint)' }}>{label}</div>
    </div>
  );
}

function Row({ label, val, warn }) {
  return (
    <div className="flex justify-between items-center px-3 py-2 rounded-lg"
      style={warn
        ? { background: 'rgba(255,198,92,.08)', border: '1px solid rgba(255,198,92,.2)' }
        : { background: 'var(--bg-inset)', border: '1px solid var(--line)' }}>
      <span className="text-xs" style={{ color: 'var(--text-faint)' }}>{label}</span>
      <span className="font-mono font-medium text-xs" style={{ color: warn ? 'var(--path)' : 'var(--text)' }}>{val}</span>
    </div>
  );
}

function LegendDot({ color, label }) {
  return (
    <div className="flex items-center gap-1.5">
      <span className="w-2 h-2 rounded-full" style={{ background: color, boxShadow: `0 0 6px ${color}` }} />
      <span>{label}</span>
    </div>
  );
}