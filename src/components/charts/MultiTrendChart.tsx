"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";

type Series = {
  data: Array<number | null>;
  label: string;
  color: string;
};

export type MultiTrendChartProps = {
  series: Series[]; // Todas las series deben tener la misma longitud
  labels?: string[]; // Etiquetas X (misma longitud que series[i].data)
  height?: number; // px
  percentGrid?: boolean; // dibuja grid 0..100
  yAxis?: boolean;
  highlightLastValue?: boolean;
  yDomain?: { min: number; max: number };
  yTicks?: number[];
  strokeWidth?: number;
};

type TooltipState = {
  x: number;
  y: number;
  date: string;
  values: string[];
  visible: boolean;
  content: string[];
  label: string;
};

function useResizeObserver<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  const [rect, setRect] = useState<DOMRect | null>(null);
  useEffect(() => {
    if (!ref.current) return;
    const el = ref.current;
    const update = () => setRect(el.getBoundingClientRect());
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return { ref, rect } as const;
}

export default function MultiTrendChart({
  series,
  labels,
  height = 224,
  percentGrid,
  yAxis = true,
  highlightLastValue = true,
  yDomain,
  yTicks,
  strokeWidth = 2.5,
}: MultiTrendChartProps) {
  const { ref, rect } = useResizeObserver<HTMLDivElement>();
  const width = rect?.width ?? 0;
  
  // Estado para tooltip
  const [tooltip, setTooltip] = useState<TooltipState>({
    visible: false,
    x: 0,
    y: 0,
    content: [],
    label: '',
    date: '',
    values: []
  });

  const padding = { l: yAxis ? 30 : 8, r: 8, t: 12, b: 18 };
  const w = Math.max(0, width - padding.l - padding.r);
  const h = Math.max(0, height - padding.t - padding.b);

  const allValues = useMemo(() => {
    const vals: number[] = [];
    series.forEach(s => s.data.forEach(v => { if (typeof v === 'number' && isFinite(v)) vals.push(v); }));
    return vals;
  }, [series]);

  const min = yDomain?.min ?? (percentGrid ? 0 : Math.min(0, ...(allValues.length ? allValues : [0])));
  const max = yDomain?.max ?? (percentGrid ? 100 : Math.max(1, ...(allValues.length ? allValues : [1])));

  const n = Math.max(0, series[0]?.data.length || 0);
  const xOf = (i: number) => {
    if (n <= 1) return padding.l + w / 2;
    const stepX = w / (n - 1);
    return padding.l + i * stepX;
  };
  const yOf = (v: number) => padding.t + (1 - (v - min) / (max - min)) * h;

  // Construir segmentos continuos por serie (para línea y área)
  const segmentsBySeries = useMemo(() => {
    return series.map(s => {
      const segs: { line: string; area: string }[] = [];
      let pts: { x: number; y: number; i: number }[] = [];
      const flush = () => {
        if (pts.length === 0) return;
        // linea
        const line = pts.reduce((acc, p, idx) => acc + (idx === 0 ? `M ${p.x} ${p.y}` : ` L ${p.x} ${p.y}`), "");
        // área (sombra hacia abajo)
        const first = pts[0];
        const last = pts[pts.length - 1];
        const baseY = padding.t + h;
        const area = `${line} L ${last.x} ${baseY} L ${first.x} ${baseY} Z`;
        segs.push({ line, area });
        pts = [];
      };
      for (let i = 0; i < n; i++) {
        const v = s.data[i];
        if (typeof v === 'number' && isFinite(v)) {
          pts.push({ x: xOf(i), y: yOf(v), i });
        } else {
          flush();
        }
      }
      flush();
      return segs;
    });
  }, [series, n, w, h, min, max]);

  const yTickValues = useMemo(() => yTicks || (percentGrid ? [0,20,40,60,80,100] : undefined), [yTicks, percentGrid]);

  // Últimos puntos válidos por serie para resaltar
  const lastPoints = useMemo(() => {
    return series.map(s => {
      for (let i = n - 1; i >= 0; i--) {
        const v = s.data[i];
        if (typeof v === 'number' && isFinite(v)) {
          return { i, v };
        }
      }
      return { i: -1, v: 0 };
    });
  }, [series, n]);

  // Funciones de manejo del mouse para tooltip
  const handleMouseMove = (e: React.MouseEvent<SVGElement>) => {
    if (n === 0 || w <= 0) return;
    
    const rect = e.currentTarget.getBoundingClientRect();
    const mouseX = e.clientX - rect.left - padding.l;
    
    if (mouseX < 0 || mouseX > w) {
      setTooltip(prev => ({ ...prev, visible: false }));
      return;
    }
    
    // Encontrar el índice más cercano
    const dataIndex = Math.round((mouseX / w) * (n - 1));
    const clampedIndex = Math.max(0, Math.min(n - 1, dataIndex));
    
  // Recopilar valores para este índice (solo el porcentaje, sin nombre de serie)
  const content: string[] = [];
    let hasData = false;
    
    series.forEach(s => {
      const value = s.data[clampedIndex];
      if (typeof value === 'number' && isFinite(value)) {
        content.push(`${value.toFixed(1)}%`);
        hasData = true;
      }
    });
    
    if (hasData) {
      const chartX = xOf(clampedIndex);
      setTooltip({
        visible: true,
        x: chartX,
        y: padding.t + 10,
        content,
        label: labels?.[clampedIndex] || `Punto ${clampedIndex + 1}`,
        date: labels?.[clampedIndex] || `Punto ${clampedIndex + 1}`,
        values: content
      });
    } else {
      setTooltip(prev => ({ ...prev, visible: false }));
    }
  };

  const handleMouseLeave = () => {
    setTooltip(prev => ({ ...prev, visible: false }));
  };

  return (
    <div ref={ref} className="relative w-full" style={{ height }}>
      <svg 
        width={width} 
        height={height}
        onMouseMove={handleMouseMove}
        onMouseLeave={handleMouseLeave}
        style={{ cursor: 'crosshair' }}
      >
        <defs>
          <filter id="multiDropShadow" x="-50%" y="-50%" width="200%" height="200%">
            <feDropShadow dx="0" dy="1" stdDeviation="1" floodOpacity="0.3" />
          </filter>
          {series.map((s, idx) => (
            <linearGradient key={idx} id={`multiGrad-${idx}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={s.color} stopOpacity={0.22} />
              <stop offset="100%" stopColor={s.color} stopOpacity={0.03} />
            </linearGradient>
          ))}
        </defs>
        {/* Grid horizontal */}
        {(percentGrid || yTickValues) && (
          <g>
            {(yTickValues || []).map((v, idx) => (
              <g key={idx}>
                <line x1={padding.l} x2={padding.l + w} y1={yOf(v)} y2={yOf(v)} stroke="currentColor" strokeOpacity={0.12} strokeDasharray="4 4" />
                {yAxis && (
                  <text x={padding.l - 6} y={yOf(v) + 3} fontSize={10} textAnchor="end" fill="currentColor" fillOpacity={0.6}>
                    {v % 1 === 0 ? `${v}%` : `${v.toFixed(1)}%`}
                  </text>
                )}
              </g>
            ))}
            {/* Eje Y */}
            {yAxis && (
              <line x1={padding.l} x2={padding.l} y1={padding.t} y2={padding.t + h} stroke="currentColor" strokeOpacity={0.25} />
            )}
          </g>
        )}

        {/* Áreas (sombra) por serie y segmentos */}
        {segmentsBySeries.map((segs, sIdx) => (
          <g key={`areas-${sIdx}`}>
            {segs.map((seg, k) => (
              <path key={k} d={seg.area} fill={`url(#multiGrad-${sIdx})`} stroke="none" />
            ))}
          </g>
        ))}

        {/* Líneas por serie y segmentos */}
        {segmentsBySeries.map((segs, sIdx) => (
          <g key={`lines-${sIdx}`}>
            {segs.map((seg, k) => (
              <path
                key={k}
                d={seg.line}
                fill="none"
                stroke={series[sIdx].color}
                strokeWidth={strokeWidth + 0.5}
                strokeLinecap="round"
                strokeLinejoin="round"
                filter="url(#multiDropShadow)"
              />
            ))}
          </g>
        ))}

        {/* Último valor por serie */}
        {highlightLastValue && lastPoints.map((p, idx) => {
          if (p.i < 0) return null;
          const x = xOf(p.i);
          const y = yOf(p.v);
          const label = `${Math.round(p.v)}%`;
          const color = series[idx].color;
          const approxWidth = label.length * 6 + 10;
          const rawBoxX = x - 5;
          const boxX = Math.min(Math.max(rawBoxX, padding.l), padding.l + w - approxWidth);
          // Posición por defecto arriba del punto
          let boxY = y - 24;
          // Si se sale por arriba, dibujar debajo del punto
          if (boxY < padding.t + 2) {
            boxY = y + 8;
          }
          // Clamp inferior por si queda muy abajo
          boxY = Math.min(boxY, padding.t + h - 18 - 2);
          return (
            <g key={`last-${idx}`}>
              <circle cx={x} cy={y} r={4} fill="#fff" stroke={color} strokeWidth={2} />
              <rect x={boxX} y={boxY} width={approxWidth} height={18} rx={4} fill="var(--background, #111827)" fillOpacity={0.85} stroke={color} strokeOpacity={0.4} />
              <text x={boxX + approxWidth / 2} y={boxY + 12} fontSize={11} textAnchor="middle" fontWeight={600} fill={color}>{label}</text>
            </g>
          );
        })}
        
        {/* Tooltip */}
        {tooltip && tooltip.visible && (() => {
          const lines = tooltip.values || [];
          const charW = 6.5; // Estimación de ancho por carácter
          const padX = 6;
          const padY = 6;
          const lh = 14; // alto de línea
          const maxLen = Math.max(0, ...lines.map(l => l?.length || 0));
          const boxW = Math.max(44, Math.round(maxLen * charW) + padX * 2);
          const boxH = padY * 2 + lh * lines.length;
          const boxX = Math.max(padding.l, Math.min(tooltip.x - boxW / 2, padding.l + w - boxW));
          const boxY = Math.max(padding.t, Math.min(tooltip.y - (boxH / 2), padding.t + h - boxH));
          return (
            <g>
              <rect
                x={boxX}
                y={boxY}
                width={boxW}
                height={boxH}
                rx={6}
                fill="var(--background, #111827)"
                fillOpacity={0.95}
                stroke="var(--border, #374151)"
                strokeWidth={1}
              />
              {lines.map((value, idx) => (
                <text
                  key={idx}
                  x={boxX + boxW / 2}
                  y={boxY + padY + (idx + 0.85) * lh}
                  fontSize={11}
                  textAnchor="middle"
                  fill={series[idx]?.color || "#999"}
                >
                  {value}
                </text>
              ))}
            </g>
          );
        })()}
      </svg>
    </div>
  );
}
