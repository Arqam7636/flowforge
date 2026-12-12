import { format } from 'date-fns';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { Schemas } from '@/lib/api';

type Point = Schemas['OverviewStats']['timeseries'][number];

const SERIES = [
  { key: 'succeeded', label: 'Succeeded', color: 'var(--success)' },
  { key: 'failed', label: 'Failed or timed out', color: 'var(--danger)' },
  { key: 'other', label: 'Other', color: 'var(--border-strong)' },
] as const;

export function ExecutionsChart({ data, range }: { data: Point[]; range: '24h' | '7d' | '30d' }) {
  const tickFormat = range === '24h' ? 'HH:mm' : 'MMM d';
  return (
    <figure>
      <div className="h-56" aria-hidden>
        <ResponsiveContainer width="100%" height="100%">
          <BarChart
            data={data}
            margin={{ top: 8, right: 8, bottom: 0, left: -16 }}
            barCategoryGap={2}
          >
            <CartesianGrid vertical={false} stroke="var(--border)" />
            <XAxis
              dataKey="bucketStart"
              tickFormatter={(v: string) => format(new Date(v), tickFormat)}
              tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }}
              tickLine={false}
              axisLine={{ stroke: 'var(--border)' }}
              minTickGap={24}
            />
            <YAxis
              allowDecimals={false}
              tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }}
              tickLine={false}
              axisLine={false}
              width={44}
            />
            <Tooltip
              cursor={{ fill: 'var(--surface-2)' }}
              labelFormatter={(v) =>
                format(new Date(String(v)), range === '24h' ? 'MMM d, HH:mm' : 'MMM d, yyyy')
              }
              contentStyle={{
                background: 'var(--surface)',
                border: '1px solid var(--border)',
                borderRadius: 6,
                fontSize: 12,
              }}
            />
            {SERIES.map((s) => (
              <Bar
                key={s.key}
                dataKey={s.key}
                name={s.label}
                stackId="x"
                fill={s.color}
                isAnimationActive={false}
              />
            ))}
          </BarChart>
        </ResponsiveContainer>
      </div>
      <figcaption className="mt-2 flex flex-wrap gap-4 text-xs text-muted-foreground">
        {SERIES.map((s) => (
          <span key={s.key} className="inline-flex items-center gap-1.5">
            <span className="size-2.5 rounded-[2px]" style={{ background: s.color }} aria-hidden />
            {s.label}
          </span>
        ))}
      </figcaption>
      <table className="sr-only">
        <caption>Executions per interval</caption>
        <thead>
          <tr>
            <th>Interval start</th>
            {SERIES.map((s) => (
              <th key={s.key}>{s.label}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.map((p) => (
            <tr key={p.bucketStart}>
              <td>{p.bucketStart}</td>
              <td>{p.succeeded}</td>
              <td>{p.failed}</td>
              <td>{p.other}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}
