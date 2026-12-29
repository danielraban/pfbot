"use client";

import * as d3 from "d3";
import { memo, useEffect, useId, useRef, useState } from "react";
import type { ChartLine, CurvePoint } from "@/lib/chart-data";

function reduced(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function useWidth<T extends Element>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!ref.current) return;
    const watch = new ResizeObserver(([entry]) => setWidth(Math.round(entry.contentRect.width)));
    watch.observe(ref.current);
    return () => watch.disconnect();
  }, []);
  return [ref, width];
}

/** A number that counts to its new value. */
export function Ticker({ value, format }: { value: number; format: (n: number) => string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const last = useRef(value);
  useEffect(() => {
    const from = last.current;
    last.current = value;
    const node = d3.select(ref.current);
    if (reduced() || from === value) {
      node.text(format(value));
      return;
    }
    node
      .transition()
      .duration(700)
      .ease(d3.easeCubicOut)
      .tween("text", function () {
        const step = d3.interpolateNumber(from, value);
        return (t) => {
          this!.textContent = format(step(t));
        };
      });
  }, [value, format]);
  return <span ref={ref}>{format(value)}</span>;
}

/** A vertical fade under a chart line: strong at `from`, gone at `to` (pixels). Colour comes from the svg's CSS color. */
function Fade({ id, from, to }: { id: string; from: number; to: number }) {
  return (
    <linearGradient id={id} gradientUnits="userSpaceOnUse" x1={0} x2={0} y1={from} y2={to}>
      <stop offset={0} stopColor="currentColor" stopOpacity={0.32} />
      <stop offset={1} stopColor="currentColor" stopOpacity={0} />
    </linearGradient>
  );
}

const SPARK_H = 64;

/** Market cap since this page first saw the coin. */
export function CapSpark({ points }: { points: { t: number; usd: number }[] }) {
  const [box, width] = useWidth<HTMLDivElement>();
  const svgRef = useRef<SVGSVGElement>(null);
  const fade = useId();

  useEffect(() => {
    if (!svgRef.current || width === 0) return;
    const svg = d3.select(svgRef.current);
    if (points.length < 2) {
      svg.selectAll("path").attr("d", null);
      svg.select(".spark-head").attr("r", 0);
      return;
    }
    const x = d3.scaleLinear().domain(d3.extent(points, (p) => p.t) as [number, number]).range([2, width - 2]);
    const [lo, hi] = d3.extent(points, (p) => p.usd) as [number, number];
    const y = d3.scaleLinear().domain([lo * 0.98, hi * 1.02]).range([SPARK_H - 2, 4]);
    const up = points[points.length - 1].usd >= points[0].usd;
    const line = d3.line<{ t: number; usd: number }>().x((p) => x(p.t)).y((p) => y(p.usd)).curve(d3.curveMonotoneX);
    const area = d3.area<{ t: number; usd: number }>().x((p) => x(p.t)).y0(SPARK_H).y1((p) => y(p.usd)).curve(d3.curveMonotoneX);
    const ms = reduced() ? 0 : 500;
    svg.attr("data-trend", up ? "up" : "down");
    svg.select(".spark-area").transition().duration(ms).attr("d", area(points));
    svg.select(".spark-line").transition().duration(ms).attr("d", line(points));
    svg
      .select(".spark-head")
      .attr("r", 3)
      .transition()
      .duration(ms)
      .attr("cx", x(points[points.length - 1].t))
      .attr("cy", y(points[points.length - 1].usd));
  }, [points, width]);

  return (
    <div ref={box} className="spark">
      <svg ref={svgRef} width={width} height={SPARK_H} aria-hidden="true">
        <defs>
          <Fade id={fade} from={4} to={SPARK_H} />
        </defs>
        <path className="spark-area" fill={`url(#${fade})`} />
        <path className="spark-line" />
        <circle className="spark-head" r={0} />
      </svg>
      {points.length < 2 ? <span className="spark-wait">Collecting market cap ticks</span> : null}
    </div>
  );
}

const POS_H = 76;

/** A held coin's market cap, with its entry, peak and stop lines: green above entry, red below. */
export function PositionChart({ points, lines }: { points: { t: number; v: number }[]; lines: ChartLine[] }) {
  const [box, width] = useWidth<HTMLDivElement>();
  const id = useId();
  if (points.length < 2 || width === 0) {
    return (
      <div ref={box} className="poschart">
        <span className="spark-wait">Waiting for price ticks</span>
      </div>
    );
  }
  const x = d3.scaleLinear().domain(d3.extent(points, (p) => p.t) as [number, number]).range([0, width - 6]);
  const [lo, hi] = d3.extent([...points.map((p) => p.v), ...lines.map((l) => l.v)]) as [number, number];
  const y = d3.scaleLinear().domain([lo, hi === lo ? hi * 1.1 : hi]).nice().range([POS_H - 3, 3]);
  const line = d3.line<{ t: number; v: number }>().x((p) => x(p.t)).y((p) => y(p.v)).curve(d3.curveMonotoneX);
  const base = y(lines.find((l) => l.key === "entry")?.v ?? points[0].v);
  const area = d3.area<{ t: number; v: number }>().x((p) => x(p.t)).y0(base).y1((p) => y(p.v)).curve(d3.curveMonotoneX);
  const [linePath, areaPath] = [line(points) ?? undefined, area(points) ?? undefined];
  const last = points[points.length - 1];
  const sides = [
    { key: "up", y: 0, h: base, strong: 0 },
    { key: "down", y: base, h: Math.max(0, POS_H - base), strong: POS_H },
  ];
  return (
    <div ref={box} className="poschart">
      <svg width={width} height={POS_H} aria-hidden="true">
        {sides.map((s) => (
          <g key={s.key} className={s.key}>
            <clipPath id={`${id}${s.key}`}>
              <rect x={0} y={s.y} width={width} height={s.h} />
            </clipPath>
            <Fade id={`${id}${s.key}f`} from={s.strong} to={base} />
            <g clipPath={`url(#${id}${s.key})`}>
              <path className="poschart-area" fill={`url(#${id}${s.key}f)`} d={areaPath} />
              <path className="poschart-line" d={linePath} />
            </g>
          </g>
        ))}
        {lines.map((l) => (
          <g key={l.key} className={`poschart-mark ${l.key}`}>
            <line x1={0} x2={width} y1={y(l.v)} y2={y(l.v)} />
            {/* Entry sits on the right, so a peak just above it does not overlap. */}
            <text x={l.key === "entry" ? width - 8 : 2} textAnchor={l.key === "entry" ? "end" : "start"} y={y(l.v) + (y(l.v) < 12 ? 10 : -3)}>
              {l.label}
            </text>
          </g>
        ))}
        <circle className={`poschart-head ${y(last.v) <= base ? "up" : "down"}`} cx={x(last.t)} cy={y(last.v)} r={3} />
      </svg>
    </div>
  );
}

const BAR_W = 76;

export function WalletBars({ wins, closed, netSol, maxAbs }: { wins: number; closed: number; netSol: number; maxAbs: number }) {
  if (closed === 0) return <span className="dim">—</span>;
  const rate = d3.scaleLinear().domain([0, 1]).range([0, BAR_W]);
  const net = d3.scaleLinear().domain([-(maxAbs || 1), maxAbs || 1]).range([0, BAR_W]);
  const mid = net(0);
  const end = net(netSol);
  return (
    <svg className="wbars" width={BAR_W} height={16} role="img" aria-label={`${Math.round((wins / closed) * 100)}% wins, ${netSol.toFixed(2)} SOL`}>
      <title>{`${wins}/${closed} won · ${netSol >= 0 ? "+" : ""}${netSol.toFixed(2)} SOL`}</title>
      <rect className="track" width={BAR_W} height={5} rx={2} />
      <rect className="rate" width={rate(wins / closed)} height={5} rx={2} />
      <rect className="track" y={9} width={BAR_W} height={5} rx={2} />
      <rect className={netSol >= 0 ? "gain" : "loss"} x={Math.min(mid, end)} y={9} width={Math.abs(end - mid)} height={5} rx={2} />
      <line x1={mid} x2={mid} y1={8} y2={15} />
    </svg>
  );
}

const CURVE_H = 36;

/** Running SOL over recent closed trades, green above zero and red below. Each trade is a dot with its result. */
export const PnlCurve = memo(function PnlCurve({ points }: { points: CurvePoint[] }) {
  const [box, width] = useWidth<HTMLDivElement>();
  const id = useId();
  // Under this there is no room for a curve: the number beside it comes first.
  const ready = points.length >= 2 && width >= 40;
  const x = d3.scaleLinear().domain(d3.extent(points, (p) => p.t) as [number, number]).range([3, width - 3]);
  const [lo, hi] = d3.extent([0, ...points.map((p) => p.sol)]) as [number, number];
  const y = d3.scaleLinear().domain([lo, hi === lo ? lo + 1 : hi]).range([CURVE_H - 3, 3]);
  const line = d3.line<CurvePoint>().x((p) => x(p.t)).y((p) => y(p.sol)).curve(d3.curveMonotoneX);
  const area = d3.area<CurvePoint>().x((p) => x(p.t)).y0(y(0)).y1((p) => y(p.sol)).curve(d3.curveMonotoneX);
  const [linePath, areaPath] = ready ? [line(points) ?? undefined, area(points) ?? undefined] : [];
  return (
    <div ref={box} className="pnlcurve" aria-hidden="true">
      {ready ? (
        <svg width={width} height={CURVE_H}>
          {[
            { key: "up", top: 0, h: y(0), strong: 0 },
            { key: "down", top: y(0), h: CURVE_H - y(0), strong: CURVE_H },
          ].map((s) => (
            <g key={s.key} className={s.key}>
              <clipPath id={`${id}${s.key}`}>
                <rect y={s.top} width={width} height={s.h} />
              </clipPath>
              <Fade id={`${id}${s.key}f`} from={s.strong} to={y(0)} />
              <g clipPath={`url(#${id}${s.key})`}>
                <path className="pnlcurve-area" fill={`url(#${id}${s.key}f)`} d={areaPath} />
                <path className="pnlcurve-line" d={linePath} />
              </g>
            </g>
          ))}
          {points.map((p) => (
            <circle key={`${p.t}${p.mint}`} className={p.pnlSol >= 0 ? "up" : "down"} cx={x(p.t)} cy={y(p.sol)} r={1.6} />
          ))}
          {/* Hover: each trade owns the strip up to halfway to its neighbours, so no dot hides another's tooltip. */}
          {points.map((p, i) => {
            const from = i === 0 ? 0 : (x(points[i - 1].t) + x(p.t)) / 2;
            const to = i === points.length - 1 ? width : (x(p.t) + x(points[i + 1].t)) / 2;
            return (
              <rect key={`${p.t}${p.mint}`} className="pnlcurve-hit" x={from} width={Math.max(0, to - from)} height={CURVE_H}>
                <title>{`${p.symbol}: ${p.pnlSol >= 0 ? "+" : "−"}${Math.abs(p.pnlSol).toFixed(3)} SOL · last ${points.length} trades ${p.sol >= 0 ? "+" : "−"}${Math.abs(p.sol).toFixed(2)}`}</title>
              </rect>
            );
          })}
        </svg>
      ) : null}
    </div>
  );
});

/** Tiny static trend line for a table row. Green when the last point is above the first. */
export function MiniSpark({ points, width = 72, height = 22 }: { points: { t: number; v: number }[]; width?: number; height?: number }) {
  if (points.length < 2) {
    return (
      <svg className="mini wait" width={width} height={height} viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" aria-hidden="true">
        <line x1={0} x2={width} y1={height / 2} y2={height / 2} />
      </svg>
    );
  }
  const x = d3.scaleLinear().domain(d3.extent(points, (p) => p.t) as [number, number]).range([1, width - 1]);
  const [lo, hi] = d3.extent(points, (p) => p.v) as [number, number];
  const y = d3.scaleLinear().domain(lo === hi ? [lo * 0.9, hi * 1.1] : [lo, hi]).range([height - 2, 2]);
  const line = d3.line<{ t: number; v: number }>().x((p) => x(p.t)).y((p) => y(p.v)).curve(d3.curveMonotoneX);
  const up = points[points.length - 1].v >= points[0].v;
  return (
    <svg className={`mini ${up ? "up" : "down"}`} width={width} height={height} viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" aria-hidden="true">
      <path className="mini-area" d={d3.area<{ t: number; v: number }>().x((p) => x(p.t)).y0(height).y1((p) => y(p.v)).curve(d3.curveMonotoneX)(points) ?? undefined} />
      <path d={line(points) ?? undefined} />
    </svg>
  );
}
