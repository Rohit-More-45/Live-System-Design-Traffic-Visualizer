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

const C = { flow: '#60a5fa', ok: '#34d399', fail: '#f87171', path: '#fbbf24' };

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
    <div className="flex flex-col h-screen bg-neutral-950 text-neutral-100 overflow-hidden" >
      {/* Header */}
      < header className="flex items-center justify-between h-14 px-6 flex-shrink-0 bg-neutral-900 border-b border-neutral-800" >
        <div className="flex items-center gap-3" >
          <span className="text-lg leading-none" >🔗</span>
          < span className="font-semibold text-sm tracking-tight text-neutral-100" > SysViz </span>
          < span className="text-xs text-neutral-500 hidden sm:inline" > Live traffic visualizer </span>
        </div>

        < div className="flex-1 flex justify-center" >
          {scaleEvent && (
            <div className={
              `text-xs font-medium px-3 py-1 rounded-full border ${scaleEvent === 'up' ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20'
                : 'bg-red-500/10 text-red-400 border-red-500/20'
              }`
            }>
              {scaleEvent === 'up' ? 'Scaling up' : 'Scaling down'
              }
            </div>
          )}
        </div>

        < div className="flex gap-2" >
          <button onClick={() => setRunning(r => !r)}
            className={`flex items-center gap-1.5 px-3.5 py-1.5 rounded-md text-xs font-medium transition-colors ${running ? 'bg-amber-500/15 text-amber-400 hover:bg-amber-500/25'
              : 'bg-blue-500/15 text-blue-400 hover:bg-blue-500/25'
              }`}>
            {running ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
            {running ? 'Pause' : 'Auto'}
          </button>
          < button onClick={reset}
            className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-md text-xs font-medium bg-neutral-800 text-neutral-400 hover:bg-neutral-700 hover:text-neutral-200 transition-colors" >
            <RotateCcw className="w-3.5 h-3.5" /> Reset
          </button>
        </div>
      </header>

      < div className="flex flex-1 overflow-hidden min-h-0" >
        {/* Canvas */}
        < div className="flex-1 relative p-5 min-w-0" >
          <div className="absolute top-8 left-8 z-10 text-[11px] font-semibold tracking-widest uppercase text-neutral-600" >
            System Topology
          </div>
          < Canvas
            handlers={handlers}
            packets={packets}
            nodeGlow={nodeGlow}
            getNodeById={getNodeById}
            queueDepth={queueDepth}
            onToggleHandler={toggleHandler}
            onHover={setHoverInfo}
          />
          {hoverInfo && (
            <div className="absolute z-30 bg-neutral-900 border border-neutral-700 rounded-lg px-3.5 py-2.5 text-xs text-neutral-300 pointer-events-none shadow-xl max-w-[220px]"
              style={{ left: hoverInfo.x + 14, top: hoverInfo.y - 10 }}>
              <div className="font-semibold text-neutral-100 mb-1 flex items-center gap-1.5" >
                {
                  hoverInfo.image ? (
                    <img src={hoverInfo.image} alt="" className="w-4 h-4 object-contain" />
                  ) : (
                    <span>{hoverInfo.symbol} </span>
                  )}
                <span>{hoverInfo.title} </span>
              </div>
              < div className="text-neutral-400 leading-snug" > {hoverInfo.desc} </div>
              {hoverInfo.extra && <div className="text-neutral-500 mt-1.5 pt-1.5 border-t border-neutral-800" > {hoverInfo.extra} </div>}
            </div>
          )}
        </div>

        {/* Panel */}
        <aside className="w-80 flex-shrink-0 bg-neutral-900 border-l border-neutral-800 overflow-y-auto p-5 flex flex-col gap-5 scrollbar-thin" >

          <Section title="Send Traffic" >
            <div className="grid grid-cols-4 gap-2 mb-3" >
              {
                [5, 10, 50, 100].map(n => (
                  <button key={n} onClick={() => fireBurst(n)}
                    className="py-2 rounded-lg text-sm font-medium bg-blue-500/10 text-blue-300 hover:bg-blue-500/20 active:scale-95 transition-all" >
                    {n}
                  </button>
                ))}
            </div>
            < div className="flex gap-2" >
              <input
                type="number" min="1" max="500" placeholder="Custom amount"
                value={customBurst} onChange={e => setCustomBurst(e.target.value)}
                className="flex-1 min-w-0 bg-neutral-950 border border-neutral-800 rounded-lg text-neutral-100 text-sm px-3 py-2 outline-none focus:border-blue-500/50 placeholder:text-neutral-600"
              />
              <button
                onClick={() => { const n = parseInt(customBurst); if (n > 0) fireBurst(Math.min(n, 500)); }}
                className="px-4 rounded-lg text-sm font-medium bg-neutral-800 text-neutral-200 hover:bg-neutral-700 active:scale-95 transition-all" >
                Send
              </button>
            </div>
          </Section>

          < Section title="Settings" >
            <div className="mb-4" >
              <div className="flex justify-between text-xs text-neutral-500 mb-2" >
                <span>Speed </span><span className="text-neutral-300 font-medium">{speed}×</span >
              </div>
              < input type="range" min="0.25" max="4" step="0.25" value={speed}
                onChange={e => setSpeed(Number(e.target.value))}
                className="w-full accent-blue-400" />
            </div>
            < div >
              <div className="text-xs text-neutral-500 mb-2" > Load Balancing </div>
              < div className="flex bg-neutral-950 border border-neutral-800 rounded-lg p-0.5 gap-0.5" >
                {
                  [['round', 'Round-robin'], ['least', 'Least conn.']].map(([val, label]) => (
                    <button key={val} onClick={() => setLbAlgo(val)}
                      className={`flex-1 py-1.5 rounded-md text-xs font-medium transition-colors ${lbAlgo === val ? 'bg-neutral-700 text-neutral-100' : 'text-neutral-500 hover:text-neutral-300'
                        }`}>
                      {label}
                    </button>
                  ))}
              </div>
            </div>
          </Section>

          < Section title="Live Stats" >
            <div className="grid grid-cols-2 gap-2 mb-3" >
              <Stat label="Sent" val={stats.sent} col="#e5e5e5" />
              <Stat label="In-flight" val={stats.inFlight} col={C.flow} />
              <Stat label="Completed" val={stats.completed} col={C.ok} />
              <Stat label="Failed" val={stats.failed} col={C.fail} />
            </div>
            < div className="h-16 mb-3" >
              <ResponsiveContainer width="100%" height="100%" >
                <LineChart data={history}>
                  <XAxis dataKey="t" hide /> <YAxis hide />
                  <RTooltip contentStyle={{ background: '#171717', border: '1px solid #333', borderRadius: 6, fontSize: 11 }} labelFormatter={() => ''} />
                  < Line type="monotone" dataKey="sent" stroke={C.flow} dot={false} strokeWidth={1.5} />
                  <Line type="monotone" dataKey="completed" stroke={C.ok} dot={false} strokeWidth={1.5} />
                </LineChart>
              </ResponsiveContainer>
            </div>
            < div className="flex flex-col gap-1.5 text-sm" >
              <Row label="Cache hit rate" val={`${hitRate}%`} />
              < Row label="Avg latency" val={`${avgLatency} ms`} />
              < Row label="Active handlers" val={alive.length} />
              <Row label="Queue depth" val={queueDepth} warn={queueDepth > 8} />
            </div>
          </Section>

          < Section title="Handlers" >
            <div className="flex flex-col gap-1.5" >
              {
                handlers.map(h => (
                  <div key={h.id} onClick={() => toggleHandler(h.id)}
                    title={h.alive ? 'Click to kill' : 'Click to revive'}
                    className={`flex items-center gap-2.5 px-2.5 py-2 rounded-lg cursor-pointer hover:bg-neutral-800/60 transition-colors ${h.alive ? '' : 'opacity-40'}`}>
                    <span className="text-sm leading-none flex-shrink-0" > {h.alive ? '⚙️' : '💀'} </span>
                    < span className="text-xs text-neutral-400 w-14 flex-shrink-0" > {h.label} </span>
                    < div className="flex-1 h-1.5 bg-neutral-800 rounded-full overflow-hidden" >
                      <div className="h-full rounded-full bg-blue-400/70 transition-all duration-500" style={{ width: `${h.alive ? h.load : 0}%` }} />
                    </div>
                    < span className="text-xs text-neutral-500 w-8 text-right" > {h.alive ? `${Math.round(h.load)}%` : '—'} </span>
                  </div>
                ))}
            </div>
          </Section>

          < div className="flex items-center gap-4 text-xs text-neutral-500 px-0.5 pt-1 border-t border-neutral-800" >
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
    <div className="relative w-full h-full rounded-xl border border-neutral-800 shadow-sm overflow-hidden" style={{ background: '#111113' }
    }>
      <svg viewBox={`0 0 ${VW} ${VH}`} className="absolute inset-0 w-full h-full" preserveAspectRatio="xMidYMid meet" >
        <defs>
          <marker id="arr" markerWidth="6" markerHeight="6" refX="3" refY="3" orient="auto" >
            <path d="M0,0 L6,3 L0,6 Z" fill="rgba(255,255,255,0.12)" />
          </marker>
        </defs>

        {
          edges.map((e, i) => {
            const a = coord(e.a), b = coord(e.b);
            if (!a || !b) return null;
            return (
              <line key={i} x1={a.x} y1={a.y} x2={b.x} y2={b.y}
                stroke={e.sync ? 'rgba(251,191,36,0.25)' : 'rgba(255,255,255,0.09)'}
                strokeWidth={e.sync ? 1 : 1.2} strokeDasharray={e.sync ? '5 6' : 'none'} markerEnd="url(#arr)" />
            );
          })}

        {
          packets.map(p => {
            const pos = packetPos(p);
            if (!pos) return null;
            return <circle key={p.id} cx={pos.x} cy={pos.y} r={4.5} fill={p.color} />;
          })
        }
      </svg>

      {
        allNodes.map(node => {
          const isHandler = node.group === 'handler';
          const isDead = isHandler && !node.alive;
          const active = (nodeGlow[node.id] || 0) > 0;
          const symbol = isDead ? '💀' : isHandler ? '⚙️' : (node.symbol || '❔');
          const image = !isDead && !isHandler ? node.image : null;
          const desc = isHandler ? HANDLER_INFO : (NODE_INFO[node.id] || '');
          const extra = isHandler ? (isDead ? 'Offline' : `${Math.round(node.load)}% load`) : null;

          return (
            <div key={node.id}
              className={`absolute -translate-x-1/2 -translate-y-1/2 ${isHandler ? 'cursor-pointer' : 'cursor-default'}`
              }
              style={{ left: `${node.x}%`, top: `${node.y}%` }}
              onClick={isHandler ? () => onToggleHandler(node.id) : undefined}
              onMouseEnter={(e) => onHover({ x: e.clientX, y: e.clientY, title: isDead ? `${node.label} (offline)` : node.label, desc, extra, symbol, image })}
              onMouseMove={(e) => onHover(h => h && ({ ...h, x: e.clientX, y: e.clientY }))}
              onMouseLeave={() => onHover(null)}
            >
              <div className={
                `relative flex flex-col items-center justify-center rounded-lg border px-3.5 py-2.5 transition-colors duration-150 ${isDead ? 'bg-neutral-900 border-neutral-800 opacity-50' : 'bg-neutral-900'
                }`
              }
                style={{
                  borderColor: isDead ? undefined : active ? nodeColor(node) : 'rgba(255,255,255,0.1)',
                  minWidth: isHandler ? 70 : 82,
                }}
              >
                {
                  node.id === 'QUEUE' && queueDepth > 0 && (
                    <span className="absolute -top-2 -right-2 w-4.5 h-4.5 rounded-full bg-amber-400 text-neutral-900 text-[10px] font-bold flex items-center justify-center">
                      {queueDepth}
                    </span>
                  )
                }
                {
                  image ? (
                    <img src={image} alt={node.label} className="w-5 h-5 object-contain mb-1" />
                  ) : (
                    <span className="text-base leading-none mb-1" > {symbol} </span>
                  )
                }
                <span className="text-[10px] font-medium text-neutral-300 leading-none text-center" > {isDead ? 'Offline' : node.label} </span>
                {isHandler && !isDead && <span className="text-[9px] text-neutral-500 leading-none mt-1" > {Math.round(node.load)} % </span>}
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
    <div>
      <div className="text-[11px] font-semibold tracking-wider uppercase text-neutral-500 mb-3" > {title} </div>
      {children}
    </div>
  );
}

function Stat({ label, val, col }) {
  return (
    <div className="bg-neutral-950 border border-neutral-800 rounded-lg px-3 py-2.5" >
      <div className="text-lg font-semibold leading-none mb-1" style={{ color: col }
      }> {val} </div>
      < div className="text-[10px] text-neutral-500" > {label} </div>
    </div>
  );
}

function Row({ label, val, warn }) {
  return (
    <div className={`flex justify-between items-center px-3 py-2 rounded-lg ${warn ? 'bg-amber-500/10' : 'bg-neutral-950'}`
    }>
      <span className="text-neutral-500 text-xs" > {label} </span>
      < span className={`font-medium text-xs ${warn ? 'text-amber-400' : 'text-neutral-200'}`}> {val} </span>
    </div>
  );
}

function LegendDot({ color, label }) {
  return (
    <div className="flex items-center gap-1.5" >
      <span className="w-2 h-2 rounded-full" style={{ background: color }
      } />
      < span > {label} </span>
    </div>
  );
}